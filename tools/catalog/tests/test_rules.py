"""The four results the engine has to reproduce, then the rest of what it says about the made-up printer."""

import build
import paths
import rules
import workshop


def codes(findings, level=None):
    return {f["code"] for f in findings if level in (None, f["level"])}


# ---- known results


def test_a4t_on_tap_with_bambu_hotend_and_wristwatch_g2_connects(trial, cat):
    b = trial()
    assert not b.problems
    assert all(p.mount for p in b.pieces.values() if p.on)
    assert workshop.result(b, cat)[0]["verdict"]["connects"]


def test_the_unknown_hotends_fit_is_only_a_guess(trial, review, cat):
    b = trial()
    unsure = [f for f in review(b) if f["code"] == "unsure-fit" and "hotend" in f["parts"]]
    assert unsure and unsure[0]["known"] == "guess" and "6.85 mm" in unsure[0]["check"]


def test_a4t_needs_another_board_mount_than_the_stealthburner_shaped_ebb(trial, review):
    b = trial(swap={"toolboard": "ebb-sb2209-v10"})
    stop = [f for f in review(b) if f["code"] == "no-connection"]
    assert len(stop) == 1 and stop[0]["level"] == "stop"
    assert "36 mm" in stop[0]["why"] and "Stealthburner" in stop[0]["why"]
    assert stop[0]["fits"] == ["ebb36-v12"]


def test_crossbow_on_a4tv2_has_only_xol_adapters(trial, review, cat):
    b = trial("a4tv2-crossbow")
    stop = next(f for f in review(b) if f["code"] == "no-connection")
    assert stop["parts"] == ["adapter", "body"] and "Xol" in stop["why"]
    assert stop["fits"] == []
    adapters = [p for p in cat.parts.values() if p["source"] == "a4tv2" and "crossbow-adapter" in p.get("tags", [])]
    assert len(adapters) == 3
    assert all(m["mount"].endswith("-xol") for p in adapters for m in p["mounts_to"])


def test_the_same_crossbow_build_connects_on_a_xol_carriage(trial):
    b = trial(
        "a4tv2-crossbow",
        swap={"body": ("a4tv2-body-bambu-o2-xol", "xol")},
        add=[("xol", "xol-carriage-v2", "gantry")],
    )
    # Tap still holds the rail block, so the Xol carriage can't go there too.
    assert [p["code"] for p in b.problems] == ["mount-full"]
    assert b.pieces["body"].mount == "xol-face" and b.pieces["cutter"].mount == "cutter-crossbow"


def test_a4t_can_hit_stock_front_idlers(trial, review):
    b = trial(swap={"idler-left": "voron-24-front-idler-left", "idler-right": "voron-24-front-idler-right"})
    hit = [f for f in review(b) if f["code"] == "conflict"]
    assert len(hit) == 1 and hit[0]["level"] == "warn" and hit[0]["known"] == "published"
    assert set(hit[0]["parts"]) == {"body", "idler-left", "idler-right"}
    assert "bfi-24-front-idler-left" in hit[0]["fits"]
    assert not [f for f in review(trial()) if f["code"] == "conflict"]


# ---- other checks


def test_the_printer_as_it_is_goes_together(printer, review):
    assert not codes(review(printer), "stop") and not codes(review(printer), "warn")


def test_a_5_volt_fan_on_a_24_volt_plug_is_stopped(trial, review):
    stop = [f for f in review(trial(swap={"hotend-fan": "fan-2510-delta-5v"})) if f["level"] == "stop"]
    assert [f["code"] for f in stop] == ["fan-voltage"]
    assert "converter" in stop[0]["fix"] and stop[0]["fits"] == ["fan-2510-24v"]


def test_missing_parts_are_named(trial, review):
    found = [f for f in review(trial(drop=["part-fan-right", "hotend-duct"])) if f["code"] == "missing-part"]
    assert len(found) == 2
    assert any("fan-4010-gdstime-12k-24v" in f["fits"] for f in found)


def test_a_third_blower_has_no_room(trial):
    b = trial(add=[("part-fan-3", "fan-4010-gdstime-12k-24v", "body")])
    assert [p["code"] for p in b.problems] == ["mount-full"]


def test_an_extruder_with_the_wrong_spacing_is_refused(trial, review):
    stop = [f for f in review(trial(swap={"extruder": "sherpa-mini"})) if f["code"] == "no-connection"]
    assert stop and "Sherpa Mini" in stop[0]["title"]


def test_wristwatch_g2_reuses_the_galileo_kit(trial, cat):
    b = trial()
    shop = rules.shopping(b, cat)
    assert any("Galileo 2" in r["name"] for r in shop["reuse"])
    assert not any("galileo" in r.get("part", "") for r in shop["buy"])
    assert sum(r["qty"] for r in shop["buy"] if r.get("part") == "fan-4010-gdstime-12k-24v") == 2


def test_the_two_filament_sensors_are_reported_lost(trial, review):
    lost = [f for f in review(trial()) if f["code"] == "lost-sensor"]
    assert lost and "wristwatch-bmg-a4t" in lost[0]["fits"]


def test_mass_adds_up_and_says_what_it_leaves_out(printer):
    m = rules.mass(printer)
    assert m["g"] == round(sum(r["g"] or 0 for r in m["parts"]), 1)
    assert m["without"] == ["BTT EBB SB2209 CAN V1.0"] and m["known"] == "guess"
    assert not {"gantry", "frame", "idler-left"} & {r["id"] for r in m["parts"]}


def test_places_add_up_to_the_nozzle(printer, trial):
    old, new = printer.nozzle()[0], trial().nozzle()[0]
    assert [round(n - o, 2) for o, n in zip(old, new, strict=True)] == [0.0, 0.45, 2.3]


def test_330_bed_moves_the_right_idler_by_80(printer):
    assert printer.pieces["idler-right"].at[0] - printer.pieces["idler-left"].at[0] == 390 + 80


def test_the_standard_printers_trial_builds_go_together(cat):
    """What the page offers for printers/voron-24."""
    for name in ("a4t-g2", "a4t-crossbow", "a4t-stock-idlers"):
        b = build.load(paths.PRINTERS / "voron-24" / "what-if" / f"{name}.toml", cat)
        r, _ = workshop.result(b, cat)
        assert r["verdict"]["buildable"], r["verdict"]["text"]


# ---- the page's swaps


def test_every_swap_of_the_simulated_printer_goes_together(cat):
    """A click must never fit something the catalog would stop, and each kind lists a name once."""
    folder = paths.PRINTERS / "voron-24"
    own = build.load(folder / "parts.toml", cat).swap
    choices = [(s["kind"], s["name"]) for s in own]
    for file in sorted((folder / "what-if").glob("*.toml")):
        b = build.load(file, cat)
        verdict = workshop.result(b, cat)[0]["verdict"]
        assert verdict["connects"] and verdict["buildable"], file.name
        mine = [s for s in b.swap if not s.get("also")]
        assert mine and all("model" in s for s in mine), file.name
        choices += [(s["kind"], s["name"]) for s in mine]
    assert len(choices) == len(set(choices))
    assert {kind for kind, _ in choices} == {"toolhead", "extruder", "hotend mount", "front idlers", "carriage", "cutter"}


def test_each_printhead_takes_only_its_own_hotend(trial, cat):
    b = build.load(paths.PRINTERS / "voron-24" / "what-if" / "v6.toml", cat)
    assert b.pieces["hotend"].mount == "sb-hotend-v6"
    entries = [dict(p.entry, part="phaetus-dragon") if p.id == "hotend" else p.entry for p in b.pieces.values()]
    wrong = build.assemble(b.path, b.name, b.printer, b.entry, entries, cat, b.base)
    assert [p["code"] for p in wrong.problems] == ["no-connection"]
