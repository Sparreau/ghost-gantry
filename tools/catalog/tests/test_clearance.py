"""The toolhead against the real 2.4 model. Skipped where local/ has no saved answer or CAD."""

import json
from dataclasses import replace

import jsonschema
import numpy as np
import pytest
import trimesh

import catalog
import clearance
import mesh
import paths
import workshop
from travel import Shape, Solid, gap, sweep


def answer(b):
    if any(mesh.cad_file(p.part) is None for p in b.toolhead() if "origin" in p.part.get("cad", {})):
        pytest.skip("local/cad is incomplete: download the CAD: uv run python fetch.py, in tools/catalog")
    res = clearance.saved(b)
    if res is None:
        pytest.skip("no saved answer: uv run python workshop.py --all --clearance, in tools/catalog")
    return {p["with"]: p for p in res["pairs"]}


def idlers_only(b):
    """Just the front idlers: quick enough to work out here."""
    if not (paths.CAD / "voron-2.4r2").exists():
        pytest.skip("local/cad has no voron-2.4r2: download the CAD: uv run python fetch.py, in tools/catalog")
    head, around, _ = clearance.shapes(b)
    t = clearance.reach(b, b.nozzle()[0][2])
    flat = np.array([1, 1, 0])
    # A coarse map is enough to tell contact from no contact.
    return sweep(head, around["idlers"], t.lo * flat, t.hi * flat, 0.1, 4.0), t


def test_a4t_touches_the_stock_idlers_in_both_front_corners_and_only_there(trial):
    b = trial(swap={"idler-left": "voron-24-front-idler-left", "idler-right": "voron-24-front-idler-right"})
    s, t = idlers_only(b)
    assert s.touches
    zones = clearance.zones(b, s, t)
    assert len(zones) == 2
    assert zones[0]["x"][0] == 0 and zones[1]["x"][1] == 330
    assert all(z["y"][0] == 0 and 10 < z["y"][1] < 25 for z in zones)


def test_a4t_clears_the_slimmer_idlers(trial):
    for name in ("bfi-24", "ramalama-24"):
        s, _ = idlers_only(trial(swap={f"idler-{k}": f"{name}-front-idler-{k}" for k in ("left", "right")}))
        assert not s.touches and s.gap - s.error > 4


def test_a_stealthburner_clears_the_stock_idlers(printer):
    p = answer(printer)["idlers"]
    assert not p["touches"] and 0.3 < p["gap"] < 1


def test_tap_screws_hang_low_on_an_a4t(printer, trial):
    """A4T asks for button heads on a Tap, for bed clearance. The geometry has to show why."""

    def tap(b):
        answer(b)
        return next(r for r in clearance.saved(b)["low"] if r["carriage"])

    now, then = tap(printer), tap(trial())
    assert "M3x50" in then["solid"] and then["above_nozzle"] < clearance.LOW < now["above_nozzle"]


def test_nothing_on_the_bed_stands_above_its_sheet(printer):
    p = answer(printer)["bed"]
    assert p["flat"] and not p["touches"] and 1 < p["gap"] < 4


def test_the_depressor_arm_is_listed_as_unchecked(trial):
    """The Crossbow's arm is in the toolhead's way on purpose, and nobody has placed it yet."""
    b = trial("a4t-crossbow")
    answer(b)
    assert any("depressor" in name for name in clearance.saved(b)["not_checked"])


def test_travel_fits_on_the_rails(printer):
    t = clearance.reach(printer, printer.nozzle()[0][2])
    assert t.slack[0] == pytest.approx(4.6, abs=0.1) and t.slack[1] == pytest.approx(5.1, abs=0.1)


def test_zones_are_in_printer_coordinates(printer):
    t = clearance.Travel(np.array([-100.0, -50, 0]), np.array([232.0, 290, 0]), np.array([5.0, 5, 0]))
    fake = type("S", (), {"blocked": [((-99.0, -48, 0), (1.0, 2, 0)), ((231.0, -48, 0), (1.0, 2, 0))]})()
    left, right = clearance.zones(printer, fake, t)
    # Contact in the first 2 mm of X and 4 mm of Y from the stops. If Y 0 is 5 mm in, it never gets there.
    assert left["x"] == [0, 2] and left["y"] == [0, 4] and left["lost"]["y"] == [0, 4]
    # At the other end the printer stops at 330, and 5 mm of slack puts contact as early as 325.
    assert right["x"] == [325, 330] and right["lost"]["x"] == [0, 5]


def test_a_door_in_front_costs_y(printer):
    """Moving the toolhead 10 mm further forward must cost 10 mm more in front of the doors."""
    door = Shape([Solid("frame|door", np.array([[x, y, z] for x in (-60.0, 400) for y in (-42.0, -38) for z in (0.0, 340)]), HULL)])
    t = clearance.reach(printer, 28.34)
    nose = Shape([Solid("cover|nose", np.array([[x, y, z] for x in (120.0, 134) for y in (100.0, 120) for z in (30.0, 60)]), HULL)])
    near = clearance._front(printer, nose, door, t, True)
    further = clearance._front(printer, Shape([s.moved((0, -10, 0)) for s in nose.solids]), door, t, True)
    assert near["room_at_y0"][0] - further["room_at_y0"][0] == pytest.approx(10, abs=0.15)
    assert near["room_at_y0"][0] == pytest.approx(100 + t.lo[1] + 38, abs=0.15)


HULL = np.array([[0, 1, 3], [0, 3, 2], [4, 6, 7], [4, 7, 5], [0, 4, 5], [0, 5, 1], [2, 3, 7], [2, 7, 6], [0, 2, 6], [0, 6, 4], [1, 5, 7], [1, 7, 3]])


def test_results_match_their_schema(printer, trial, cat):
    schema = json.loads((paths.SCHEMA / "result.schema.json").read_text(encoding="utf-8"))
    for b in (printer, trial(), trial("a4tv2-crossbow")):
        r, _ = workshop.result(b, cat, workshop.travel_of(b, make=False))
        jsonschema.Draft202012Validator(schema).validate(json.loads(json.dumps(r)))


def test_the_converted_printer_gives_the_same_answer(trial):
    """local/models/voron24-250.glb was converted by other code. Its idlers must measure the same."""
    model = mesh.printer_model("voron24-250")
    if model is None:
        pytest.skip("local/models has no voron24-250.glb: tools/cad/README.md says how to make it")
    file, origin = model
    b = trial(swap={"idler-left": "voron-24-front-idler-left", "idler-right": "voron-24-front-idler-right"})
    grown = np.array([b.entry["size"]["bed"] - 250, 0, 0])
    model = [Solid(n, p + origin + grown, f) for n, p, f in mesh.solids(file) if "Front Idler A" in n]
    drawn = clearance.piece_solids(b, b.pieces["idler-right"])
    if not (model and drawn):
        pytest.skip("one of the two models has no idler to compare")
    model, drawn = Shape(model), Shape(drawn)
    assert np.allclose(model.lo, drawn.lo, atol=0.1) and np.allclose(model.hi, drawn.hi, atol=0.1)
    head, _, _ = clearance.shapes(b)
    t = clearance.reach(b, b.nozzle()[0][2])
    for x, y in ((0, 60), (-8, 25), (-30, 0)):  # near the right front corner, not touching
        move = (t.hi[0] + x, t.lo[1] + y, 0)
        ours, theirs = gap(head, drawn, move).gap, gap(head, model, move).gap
        assert ours > 0 and theirs == pytest.approx(ours, abs=0.2)


def plugs_with(b, **cad):
    """The plug check, with the toolboard's CAD placed another way."""
    piece = b.pieces["toolboard"]
    if mesh.cad_file(piece.part) is None:
        pytest.skip("local/cad has no toolboard: download the CAD: uv run python fetch.py, in tools/catalog")
    piece.part = {**piece.part, "cad": {**piece.part["cad"], **cad}}
    return clearance.plugs(b)


def test_every_boards_plugs_can_go_in(printer, trial):
    for b in (printer, trial(), trial("a4t-crossbow"), trial("a4t-stock-idlers")):
        assert plugs_with(b) == [], b.name


def test_a_board_back_to_front_is_caught(trial):
    """How the EBB36 was first placed: headers toward the motor, some of them inside the WristWatch's mount."""
    blocked = plugs_with(trial(), axes="x -z y", origin=[25.72, 17.96, 0])
    assert {"P9", "P10", "P12"} <= {r["plug"] for r in blocked}
    assert {r["against"] for r in blocked} <= {"A4T board mount for WristWatch G2", "WristWatch G2 extruder"}


def test_a_blocked_plug_is_reported(trial):
    b = trial()
    res = answer(b) and clearance.saved(b)
    row = {"id": "toolboard", "part": "Board", "plug": "P9", "against": "Mount"}
    told = [f for f in clearance.report({**res, "plugs": [row, {**row, "plug": "P10"}]})["findings"] if f["code"] == "plugs"]
    assert len(told) == 1 and told[0]["level"] == "warn" and "2 plugs" in told[0]["title"] and "P10, P9" in told[0]["why"]


def test_the_board_sits_where_the_a4t_model_has_it(trial):
    """catalog/toolhead-a4t was placed separately. The board must land in the same spot."""
    file = paths.MODELS / "toolhead-a4t.glb"
    if not file.exists():
        pytest.skip("local/models has no toolhead-a4t.glb: tools/cad/README.md says how to make it")
    b = trial()
    ours = Shape(clearance.piece_solids(b, b.pieces["toolboard"]))
    theirs = Shape([Solid(n, p, f) for n, p, f in mesh.solids(file) if "EBB36 CAN" in n])
    # The two toolheads' origins differ, so compare the board's place relative to its mount.
    mount = Shape(clearance.piece_solids(b, b.pieces["board-mount"]))
    held = Shape([Solid(n, p, f) for n, p, f in mesh.solids(file) if "EBB36 mount" in n])
    assert np.allclose(ours.lo - mount.lo, theirs.lo - held.lo, atol=0.15)
    assert np.allclose(ours.hi - mount.hi, theirs.hi - held.hi, atol=0.15)


def test_the_real_330_and_the_stretched_250_agree(printer, monkeypatch):
    """Voron only draws a 250. The converted 330 has every part moved by rule, checked against published lengths."""
    if mesh.printer_model("voron24-330") is None:
        pytest.skip("local/models has no voron24-330.glb: tools/cad/README.md says how to make it")
    _, real, _ = clearance.shapes(printer)
    monkeypatch.setattr(clearance, "model_name", lambda b: "none")
    _, drawn, _ = clearance.shapes(printer)
    for g in ("gantry", "beam", "bed", "idlers"):
        assert np.allclose(real[g].lo[:2], drawn[g].lo[:2], atol=0.7) and np.allclose(real[g].hi, drawn[g].hi, atol=0.1), g
    assert real["frame"].hi[2] == pytest.approx(drawn["frame"].hi[2] + 80, abs=0.1)


def test_the_top_of_the_frame_is_checked_with_z_at_its_limit(printer):
    t = clearance.reach(printer, 28.34)

    def box(name, lo, hi):
        return Shape([Solid(name, np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])], float), HULL)])

    head = box("extruder|top", (100, 120, 100), (150, 160, 170))
    beam = box("frame|beam", (-60, -20, 170 + t.hi[2] + 3), (400, 420, 170 + t.hi[2] + 23))
    p = clearance._top(printer, head, beam, t)
    assert not p["touches"] and p["gap"] == pytest.approx(3, abs=0.15)


def test_nobody_is_told_to_push_the_gantry_up_by_hand(printer):
    """A 2.4's gantry sinks when its motors are off."""
    pair = answer(printer)["top"]
    res = {**clearance.saved(printer), "pairs": [{**pair, "touches": False, "far": False, "gap": 1.0}]}
    (told,) = [f for f in clearance.report(res)["findings"] if "top of the frame" in f["title"]]
    assert "Measure, don't move" in told["check"] and "push" not in told["check"]


def test_a_frame_too_low_for_the_z_travel_is_named(printer, monkeypatch):
    """The tall printer's parts.toml once pointed at the ordinary 330 frame."""
    x, y, z = printer.nozzle()[0]

    def box(name, at, size):
        m = trimesh.creation.box(size)
        return Solid(name, m.vertices + np.array(at, float), m.faces)

    head = Shape([box("cover|head", (x, y, z + 65), (60, 60, 130))])
    lid = Shape([box("frame|Top Panel", (165, 165, 455), (480, 480, 8))])
    monkeypatch.setattr(clearance, "shapes", lambda b: (head, {"frame": lid}, []))
    monkeypatch.setattr(mesh, "printer_model", lambda name: ("a file", np.zeros(3)))
    tall = replace(printer, entry={**printer.entry, "size": {"bed": 330}, "travel": {**printer.entry["travel"], "z": [-5, 460]}})
    with pytest.raises(catalog.CatalogError) as e:
        clearance.run(tall)
    said = str(e.value)
    assert "voron24-330 frame ends 459 mm above the bed" in said and "Z travel of 460 mm" in said
    assert "\n" not in said and said.count(". ") == 0 and said.endswith(".")
    clearance._tall_enough(printer, head, lid, (x, y, z), clearance.reach(printer, z))  # the printer's own 290 mm fits
