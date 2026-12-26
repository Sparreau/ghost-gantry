"""Does a build's toolhead touch the idlers, gantry, frame or doors anywhere it can go?

    uv run python clearance.py voron-24             the printer as it is
    uv run python clearance.py voron-24 a4t-g2      a trial build

Works in the coordinates of Voron's 2.4 r2 model. Where a printer's own X 0 and Y 0 sit in that
model depends on its endstops, so the toolhead is moved over everything the rails allow, and the
result says how the unknown few millimeters change the answer.
"""

import argparse
import hashlib
import json
import re
import sys
from dataclasses import dataclass

import numpy as np

import build as builds
import catalog
import mesh
import paths
from travel import Shape, Solid, Sweep, limit, sweep, touches

TOL = 0.1  # mm: how closely the smallest gap is searched for
ERROR = 0.2  # mm: search, both meshes, and rounding together
CELL = 0.5
CLOSE = 2.0  # mm: closer than this is worth a look on the real printer
LOW = 2.5  # mm: a carriage that hangs closer to the nozzle's level than this may touch while probing
RULES = 7  # raise it when this file changes what it answers

# From the 2.4 r2 model with a 250 bed: rail, block and where the toolhead is drawn.
X_RAIL, X_BLOCK, X_DRAWN = (-23.0, 277.0), 45.4, 127.0
Y_RAIL, Y_BLOCK, Y_DRAWN = (17.0, 317.0), 39.9, 167.15
SHEET = -0.09  # top of the build sheet
TOP = 345.0  # without a model of the right size, higher than this isn't checked: the 250 frame is lower
PLUG_ROOM = 8.0  # mm: a guess. A plug stands about 3 mm above its header, and its wires need some to bend

FLEXIBLE = ("Belt/", "Cable_Chain", "Cable Chain", "/IGUS", "Z Belts")
GROUPS = {
    "idlers": "front idlers",
    "beam": "X extrusion and XY joints",
    "gantry": "Y extrusions, AB drives and Z joints",
    "bed": "bed",
    "frame": "frame, panels and doors",
    "top": "top of the frame, with Z at its limit",
}
CHECK_TOP = (  # a 2.4's gantry sinks when the motors are off, so nobody can hold it up there and look
    "Measure, don't move: from the bed up to the frame part named here, minus from the nozzle's tip up to the top of the "
    "toolhead. The answer must be more than position_max in [stepper_z]."
)
NEARBY = ("idler", "gantry", "frame", "depressor")  # not on the toolhead, but in its way


@dataclass
class Travel:
    """Moves of the toolhead from where the model draws it. Printer position = move - lo - slack."""

    lo: np.ndarray
    hi: np.ndarray
    slack: np.ndarray  # rail length left over once the config's travel is used


def reach(b: builds.Build, nozzle_z: float) -> Travel:
    grow = b.entry["size"]["bed"] - 250
    t = b.entry["travel"]
    lo = np.array([X_RAIL[0] + X_BLOCK / 2 - X_DRAWN, Y_RAIL[0] + Y_BLOCK / 2 - Y_DRAWN, SHEET - nozzle_z])
    hi = np.array([X_RAIL[1] + grow - X_BLOCK / 2 - X_DRAWN, Y_RAIL[1] + grow - Y_BLOCK / 2 - Y_DRAWN, 0.0])
    hi[2] = lo[2] + t["z"][1]
    slack = np.array([hi[0] - lo[0] - (t["x"][1] - t["x"][0]), hi[1] - lo[1] - (t["y"][1] - t["y"][0]), 0.0])
    return Travel(lo, hi, np.maximum(slack, 0))


def piece_solids(b: builds.Build, p: builds.Piece) -> list[Solid] | None:
    if p.at is None:
        return None
    if p.part.get("cad", {}).get("size") and (solids := mesh.from_printer(p.part, model_name(b))):
        # The model draws its X beam at the middle of its own travel. Bring it in line with the toolhead.
        face = next((o["at"][1] for o in p.part["offers"] if o["mount"] == "mgn12h"), None)
        along = [0, face - mesh.carriage_face(model_name(b)) if face else 0, 0]
        return [Solid(f"{p.id}|{s.name}", s.points + p.at + (along if _on_beam(s) else 0), s.faces) for s in solids]
    solids = mesh.placed(p.part)
    if solids is None:
        return None
    if p.part["cad"].get("size"):
        grow = b.entry["size"]["bed"] - p.part["cad"]["size"]
        solids = [mesh.stretched(s, {"x": grow, "y": 0 if _on_beam(s) else grow}) for s in solids]
    return [Solid(f"{p.id}|{s.name}", s.points + np.array(p.at), s.faces) for s in solids]


def model_name(b: builds.Build) -> str:
    """The converted printer that matches this one's size (catalog/voron24-<size>/)."""
    return b.entry["size"].get("model", f"voron24-{b.entry['size']['bed']:g}")


def _on_beam(s: Solid) -> bool:
    return "X Axis" in s.name


def group_of(b: builds.Build, p: builds.Piece, s: Solid) -> str | None:
    if any(t in f"{s.name}/" for t in FLEXIBLE):
        return None
    if p.part["kind"] == "idler":
        return "idlers"
    if p.part["kind"] == "gantry":
        return "beam" if _on_beam(s) else "gantry"
    if p.part["kind"] == "frame":
        return "bed" if "Bed Components" in s.name else "frame"
    return None


def shapes(b: builds.Build) -> tuple[Shape, dict[str, Shape], list[str]]:
    """The toolhead, everything it could meet, and the parts left out because nobody placed them."""
    riding = b.toolhead()
    head, left_out = [], []
    for p in riding:
        solids = piece_solids(b, p)
        if solids:
            head += solids
        elif p.part["kind"] not in ("light",):
            left_out.append(p.part["name"])
    around: dict[str, list[Solid]] = {}
    for p in b.pieces.values():
        if p in riding:
            continue
        solids = piece_solids(b, p)
        if solids is None and p.part["kind"] in NEARBY:
            left_out.append(p.part["name"])
        for s in solids or []:
            g = group_of(b, p, s)
            if g:
                around.setdefault(g, []).append(s)
    return Shape(head), {g: Shape(s) for g, s in around.items()}, list(dict.fromkeys(left_out))


def _who(b: builds.Build, name: str) -> tuple[str, str]:
    """The part a solid belongs to, and its own name in the CAD file."""
    pid, _, path = name.partition("|")
    own = [w for w in path.split("/") if w not in ("SOLID", "COMPOUND")]
    return b.pieces[pid].part["name"], re.sub(r"(\s*\(\d+\)| v\d+)+$", "", own[-1]) if own else ""


def run(b: builds.Build, progress=lambda text: None) -> dict:
    head, around, left_out = shapes(b)
    nozzle, nozzle_known = b.nozzle()
    travel = reach(b, nozzle[2])
    carriage = next(p for p in b.pieces.values() if p.mount == "mgn12h").id
    # The carriage is made to ride on the beam, so its own closeness to it says nothing.
    rider = Shape([s for s in head.solids if s.name.partition("|")[0] != carriage])
    full = mesh.printer_model(model_name(b)) is not None
    if full and "frame" in around:
        _tall_enough(b, head, around["frame"], nozzle, travel)
    pairs = []
    for group, axes in (("idlers", (1, 1, 0)), ("gantry", (1, 1, 0)), ("beam", (1, 0, 0))):
        if group in around:
            progress(GROUPS[group])
            free = np.array(axes, float)
            s = sweep(rider if group == "beam" else head, around[group], travel.lo * free, travel.hi * free, TOL, CELL)
            pairs.append(_pair(b, group, s, travel))
    if "frame" in around:
        progress(GROUPS["frame"])
        pairs.append(_front(b, head, around["frame"], travel, full))
        if full:
            pairs.append(_top(b, head, around["frame"], travel))
    if "bed" in around:
        pairs.append(_bed(b, head, around["bed"], nozzle, travel))
    return {
        "format": 1,
        "key": key(b),
        "pairs": pairs,
        "plugs": plugs(b),
        "low": low(b, head, nozzle, carriage),
        "model": f"{model_name(b)}.glb" if full else "Voron's 250, stretched",
        "nozzle": {"at": nozzle, "known": nozzle_known},
        "reach": {
            "x": [0, b.entry["travel"]["x"][1]],
            "y": [0, b.entry["travel"]["y"][1]],
            "slack": [round(float(v), 1) for v in travel.slack[:2]],
        },
        "error": ERROR,
        "not_checked": [
            *left_out,
            "Belts, cable chains, wires and the umbilical",
            "Anything added to the printer that isn't in its parts list",
            *([] if full else ["The top of the frame at full height"]),
        ],
    }


def _pair(b: builds.Build, group: str, s: Sweep, travel: Travel) -> dict:
    out = {
        "with": group,
        "name": GROUPS[group],
        "touches": s.touches,
        "gap": round(s.gap, 2),
        "far": s.near is None or s.gap >= 25,
        "looks": s.looks,
    }
    if s.near and s.near.a:
        out["part"], out["solid"] = _who(b, s.near.a)
        out["against"], out["against_solid"] = _who(b, s.near.b)
        out["at"] = _printer(np.array(s.at), travel)
        out["point"] = [round(float(v), 1) for v in s.near.point]
    if s.touches:
        out["zones"] = zones(b, s, travel)
    return out


def _front(b: builds.Build, head: Shape, frame: Shape, t: Travel, full: bool) -> dict:
    """The frame, panels and doors: how far back Y 0 has to be for the toolhead to miss them all."""
    hi = t.hi.copy()
    if full:
        low = Shape([s for s in frame.solids if not _overhead(s, t)])
    else:
        low = Shape([s for s in frame.solids if s.lo[2] < TOP - 15])
        hi[2] = min(hi[2], TOP - head.hi[2])
    # Start further forward than the rail allows, so there's always something to measure from.
    lo = t.lo.copy()
    lo[1] -= 30
    start, what = limit(head, low, lo, hi, axis=1)
    need = start - t.lo[1]  # from the rail's front stop; under 0 when there's room to spare
    out = {
        "with": "frame",
        "name": GROUPS["frame"],
        "touches": need > t.slack[1],
        "depends": 0 < need <= t.slack[1],
        "gap": round(float(max(-need, 0)), 2),
        "room_at_y0": [round(float(-need), 1), round(float(t.slack[1] - need), 1)],
        "lost": {"y": [round(float(max(need - t.slack[1], 0)), 1), round(float(max(need, 0)), 1)]},
        "far": False,
    }
    if what:
        out["part"], out["solid"] = _who(b, what.a)
        out["against"], out["against_solid"] = _who(b, what.b)
    return out


def _overhead(s: Solid, t: Travel) -> bool:
    """Part of the top: it starts well above the highest the nozzle goes."""
    return s.lo[2] > t.hi[2] - t.lo[2] + 50


def _tall_enough(b: builds.Build, head: Shape, frame: Shape, nozzle, t: Travel) -> None:
    """A frame with nothing above the toolhead's highest place is the wrong frame, or the travel is wrong."""
    if any(_overhead(s, t) for s in frame.solids):
        return
    raise catalog.CatalogError(
        f"{b.name}: the {model_name(b)} frame ends {frame.hi[2] - SHEET:.0f} mm above the bed, too low for a Z travel of "
        f"{b.entry['travel']['z'][1]:g} mm and a toolhead that stands {head.hi[2] - nozzle[2]:.0f} mm above its nozzle, "
        "so correct `model` under [size] or `z` under [travel] in its parts.toml."
    )


def _top(b: builds.Build, head: Shape, frame: Shape, t: Travel) -> dict:
    """The top of the frame, with the gantry as high as the config lets it go."""
    top = Shape([s for s in frame.solids if _overhead(s, t)])
    lo, hi = t.lo.copy(), t.hi.copy()
    lo[2] = hi[2]
    return _pair(b, "top", sweep(head, top, lo, hi, TOL, CELL), t)


def plugs(b: builds.Build) -> list[dict]:
    """Board plugs with something in the way: a printed mount, the motor, another part of the toolhead.

    Which way a plug goes in comes from the board's own CAD: away from the circuit board, on the side
    where its header stands. So a board put on back to front shows up here. `covers` are lids that go
    on once the plugs are in.
    """
    out = []
    for p in b.toolhead():
        want = p.part.get("cad", {}).get("plugs")
        solids = piece_solids(b, p) if want else None
        if not solids:
            continue
        board = next(s for s in solids if want["board"] in _path(s))
        thin = int(np.argmin(board.hi - board.lo))
        headers: dict[str, list[Solid]] = {}
        for s in solids:
            if name := _header(_path(s), want["headers"]):
                headers.setdefault(name, []).append(s)
        if not headers:
            raise ValueError(f"{p.part['id']}: no header in its CAD matches `plugs`")
        lids = want.get("covers", [])
        others = [s for q in b.toolhead() if q is not p for s in piece_solids(b, q) or []]
        others = Shape([s for s in others if not any(t in _path(s) for t in lids)])
        for name, group in headers.items():
            points = np.concatenate([s.points for s in group])
            side = np.sign(points[:, thin].min() + points[:, thin].max() - board.lo[thin] - board.hi[thin])
            face = board.hi[thin] if side > 0 else board.lo[thin]
            # Only what stands on the board. Its pins go through to the other side, where no plug goes.
            body = mesh.hull(Solid(name, points[(points[:, thin] - face) * side > -0.05], group[0].faces))
            way = np.zeros(3)
            way[thin] = side * PLUG_ROOM
            if hit := touches(Shape([body]), others, np.minimum(way, 0), np.maximum(way, 0)):
                out.append({"id": p.id, "part": p.part["name"], "plug": name, "against": _who(b, hit.b)[0]})
    return out


def _path(s: Solid) -> str:
    return f"/{s.name.partition('|')[2]}/"


def _header(path: str, words: list[str]) -> str | None:
    """A header's name on the board: "P11" for .../P11/XH2.54-4P/..., which may be many solids."""
    return next((path[: path.index(w)].rpartition("/")[2] for w in words if w in path), None)


def _bed(b: builds.Build, head: Shape, bed: Shape, nozzle, t: Travel) -> dict:
    """Everything but the nozzle's tip against the bed, with the nozzle on the build sheet.

    A bed with nothing standing above its sheet can't be closer than the lowest thing on the toolhead,
    wherever the toolhead is, so no sweep is needed. Anything taller is reported, not guessed at.
    """
    lowest = min(head.solids, key=lambda s: s.lo[2])
    gap = float(lowest.lo[2] + t.lo[2] - bed.hi[2])
    out = {"with": "bed", "name": GROUPS["bed"], "touches": gap <= 0, "gap": round(max(gap, 0), 2), "far": False}
    out["flat"] = bool(bed.hi[2] <= SHEET + 0.01)
    out["part"], out["solid"] = _who(b, lowest.name)
    return out


def _printer(move: np.ndarray, t: Travel) -> dict:
    """A move as printer coordinates: a range, because the endstops' places aren't known."""
    p, end = move - t.lo, t.hi - t.lo - t.slack
    return {k: [round(float(np.clip(p[i] - s, 0, end[i])), 1) for s in (t.slack[i], 0)] for i, k in enumerate("xyz")}


def zones(b: builds.Build, s: Sweep, t: Travel) -> list[dict]:
    """The blocked positions, in printer coordinates, as separate boxes."""
    cells = [(np.subtract(c, h), np.add(c, h)) for c, h in s.blocked]
    groups: list[list] = []
    for lo, hi in cells:
        mine, rest = [], []
        for g in groups:
            (mine if any((lo <= h2 + 1e-6).all() and (hi >= l2 - 1e-6).all() for l2, h2 in g) else rest).append(g)
        groups = [*rest, [(lo, hi)] + [c for g in mine for c in g]]
    out = []
    full = np.array([b.entry["travel"][k][1] for k in "xyz"], float)
    for g in groups:
        lo, hi = np.min([c[0] for c in g], 0) - t.lo, np.max([c[1] for c in g], 0) - t.lo
        zone = {"cells": len(g)}
        for i, k in enumerate("xyz"):
            # With all the slack before 0 the zone reads low; with none of it there it reads high.
            zone[k] = [round(float(np.clip(lo[i] - t.slack[i], 0, full[i])), 1), round(float(np.clip(hi[i], 0, full[i])), 1)]
        # Staying out of the zone along either axis is enough: this is what each would cost.
        zone["lost"] = {k: _lost(lo[i], hi[i], t.slack[i], full[i]) for i, k in enumerate("xy")}
        out.append(zone)
    return sorted(out, key=lambda z: (z["y"][0], z["x"][0]))


def _lost(lo: float, hi: float, slack: float, full: float) -> list[float]:
    """Travel given up by staying out of the zone, from whichever end is nearer: least and most."""
    answers = [0.0 if hi - s <= 0 or lo - s >= full else min(hi - s, full - lo + s) for s in (0.0, slack)]
    return [round(float(min(answers)), 1), round(float(max(answers)), 1)]


def report(res: dict, base: dict | None = None) -> dict:
    """The result with findings and short lines, for the rules engine and the web page."""
    findings, lines = [], []
    how = f"Meshes from the parts' own CAD, moved over the full travel. Good to {ERROR} mm if the parts are as drawn."
    before = {p["with"]: p for p in base["pairs"]} if base else {}
    for p in res["pairs"]:
        old = before.get(p["with"])
        was = "" if not old else f" The toolhead on the printer now {_brief(old)}."
        claim = {"known": "derived", "how": how, "parts": []}
        if p["with"] == "frame":
            a, z = p["room_at_y0"]
            if p["touches"] or p["depends"]:
                level = "warn" if p["touches"] else "check"
                title = f"{p['part']} {'hits' if p['touches'] else 'may hit'} {p['against_solid']}"
                why = f"At Y 0 there's between {a} and {z} mm of room, depending on where Y 0 is on this printer. Below zero means contact.{was}"
                check = "Set Y to 0 by hand, power off, doors closed, and measure from the toolhead's nose to the door."
                findings.append({"level": level, "code": "clearance", "title": title, "why": why, **claim, "check": check})
            lines.append(f"Doors and frame: {a} to {z} mm of room in front of the toolhead at Y 0.")
        elif p["with"] == "bed":
            if p["flat"] and not p["touches"]:
                lines.append(f"Clears the bed by {p['gap']:.1f} mm with the nozzle on it: {p['part']} ({p['solid']}) is lowest.")
            else:
                title = f"{p['part']} may hit the bed"
                why = "Something stands above the build sheet, or hangs below the nozzle."
                findings.append({"level": "warn", "code": "clearance", "title": title, "why": why, **claim, "check": "Look at both by hand, power off."})
                lines.append("May hit the bed.")
        elif p["touches"]:
            where = "; ".join(_zone(z) for z in p["zones"])
            title = f"{p['part']} hits the {p['name']}"
            why = f"It touches the {p['against']} ({where}).{was}"
            check = CHECK_TOP if p["with"] == "top" else "Power off, push the toolhead slowly into those corners by hand before the first homing."
            findings.append({"level": "warn", "code": "clearance", "title": title, "why": why, **claim, "check": check})
            lines.append(f"Hits the {p['name']}: {where}. Avoiding it costs {_cost(p['zones'])}.")
        elif p["far"]:
            lines.append(f"Clears the {p['name']} by more than 25 mm.")
        else:
            lines.append(f"Clears the {p['name']} by {p['gap']:.1f} mm.")
            if p["gap"] < CLOSE:
                title = f"Only {p['gap']:.1f} mm between {p['part']} and the {p['name']}"
                why = f"Closest to “{p['against_solid']}” near X {_span(p['at']['x'])}, Y {_span(p['at']['y'])}. A printed part that's a little off could touch.{was}"
                check = CHECK_TOP if p["with"] == "top" else "Power off, push the toolhead there by hand and look at the gap."
                findings.append({"level": "check", "code": "clearance", "title": title, "why": why, **claim, "check": check})
    if res["plugs"]:
        boards: dict[tuple, list] = {}
        for r in res["plugs"]:
            boards.setdefault((r["id"], r["part"], r["against"]), []).append(r["plug"])
        for (pid, part, against), names in boards.items():
            title = f"{len(names)} plug{'s' if len(names) > 1 else ''} on {part} can't go in: {against} is in the way"
            why = f"Each needs {PLUG_ROOM:g} mm of free space in front of it. Blocked: {', '.join(sorted(set(names)))}."
            check = "Look at which way the board faces, and try a plug before screwing it down."
            findings.append({"level": "warn", "code": "plugs", "title": title, "why": why, "known": "derived", "how": how, "parts": [pid], "check": check})
    hang = next((r for r in res["low"] if r["carriage"]), None)
    if hang and hang["above_nozzle"] < LOW:
        old = next((r for r in base["low"] if r["carriage"]), None) if base else None
        was = f" On the printer now it's {old['above_nozzle']} mm." if old else ""
        title = f"{hang['part']} hangs only {hang['above_nozzle']} mm above the nozzle's level"
        why = f"Its lowest piece is {hang['solid']}. While a nozzle probe lifts the toolhead, the carriage comes closer to the bed still.{was}"
        check = "Use button-head screws there, and slide a feeler gauge under them with the nozzle on the bed."
        findings.append({"level": "check", "code": "clearance", "title": title, "why": why, "known": "derived", "how": how, "parts": [], "check": check})
    lines.append(f"Not checked: {'; '.join(res['not_checked'])}.")
    return {**res, "findings": findings, "lines": lines}


def _brief(p: dict) -> str:
    if p["with"] == "frame":
        return f"has {p['room_at_y0'][0]} to {p['room_at_y0'][1]} mm there"
    if p["touches"]:
        return "touches there too"
    return "clears it by more than 25 mm" if p["far"] else f"clears it by {p['gap']:.1f} mm"


def _span(v: list[float]) -> str:
    return f"{v[0]:g}" if v[0] == v[1] else f"{v[0]:g} to {v[1]:g}"


def _zone(z: dict) -> str:
    x = f"X under {z['x'][1]:g}" if z["x"][0] == 0 else f"X over {z['x'][0]:g}"
    y = f"Y under {z['y'][1]:g}" if z["y"][0] == 0 else f"Y {z['y'][0]:g} to {z['y'][1]:g}"
    return f"{x} with {y}"


def _cost(zones: list[dict]) -> str:
    """The cheaper of giving up Y once, or X at each side."""
    y = [max(z["lost"]["y"][i] for z in zones) for i in (0, 1)]
    x = [sum(z["lost"]["x"][i] for z in zones) for i in (0, 1)]
    return f"{_span(y)} mm of Y, or {_span(x)} mm of X"


def low(b: builds.Build, head: Shape, nozzle, carriage: str) -> list[dict]:
    """What hangs lowest after the nozzle: it's what a curled print or a bed clip would catch."""
    rows = {}
    for s in sorted(head.solids, key=lambda s: -s.lo[2]):  # so the lowest solid of each part stays
        pid = s.name.partition("|")[0]
        name, solid = _who(b, s.name)
        above = round(float(s.lo[2]) - nozzle[2], 1)
        rows[pid] = {"part": name, "solid": solid, "above_nozzle": above, "carriage": pid == carriage}
    return sorted(rows.values(), key=lambda r: r["above_nozzle"])[:6]


def key(b: builds.Build) -> str:
    """Changes when any part, place or file that matters does."""
    rows = [RULES, model_name(b), b.entry["size"]["bed"], b.entry["travel"]]
    for p in b.pieces.values():
        file = mesh.cad_file(p.part)
        shape = mesh.fingerprint(p.part, model_name(b)) if p.part.get("cad", {}).get("size") else None
        rows.append([p.id, p.part["id"], p.at, p.part.get("cad"), shape or (file.stat().st_size if file else 0), p.part.get("points")])
    return hashlib.sha256(json.dumps(rows, sort_keys=True, default=str).encode()).hexdigest()[:16]


def saved(b: builds.Build, make: bool = False, progress=lambda text: None) -> dict | None:
    """The stored result for this exact build, or a new one if asked."""
    file = paths.OUT / "clearance" / f"{key(b)}.json"
    if file.exists():
        return json.loads(file.read_text(encoding="utf-8"))
    if not make:
        return None
    text = json.dumps(run(b, progress), indent=1, default=lambda number: number.item())
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text + "\n", encoding="utf-8", newline="\n")
    return json.loads(text)


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("printer")
    ap.add_argument("trial", nargs="?")
    args = ap.parse_args()
    folder = paths.PRINTERS / args.printer
    b = builds.load(folder / "what-if" / f"{args.trial}.toml" if args.trial else folder / "parts.toml", catalog.load())
    res = saved(b, make=True, progress=lambda t: print(f"checking {t}", file=sys.stderr, flush=True))
    print(json.dumps(report(res), indent=1))


if __name__ == "__main__":
    try:
        main()
    except catalog.CatalogError as e:
        sys.exit(str(e))
