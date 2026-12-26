"""Write a machine's structure.json: what moves with what, and where every motor, wheel, belt and
rail is. All positions come from the CAD's shapes; the machine.toml that a frame.toml names only says
which parts to look at and what they're called.

    uv run --project tools/cad python -I tools/cad/structure.py catalog/voron24-330/frame.toml

How things are measured:
- wheel: axis from the part's round faces; the belt runs in the widest gap between its flanges;
  teeth are counted from the tooth gaps in the model, or worked out from the radius if the model
  is smooth, and must match the "20T" in the part's name.
- belt: its outline is followed round the belt's flat side. Each arc is matched to a wheel by its
  center, and which way it curls tells the toothed side from the back. The order of the wheels
  comes from the outline, not from names.
- rail: ends, mounting face and direction from its screw holes.
- Z joint: the center of the ball seat between its two halves.
"""

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import chains as cable  # noqa: E402
from geometry import world_cylinders  # noqa: E402
from OCP.BRep import BRep_Tool  # noqa: E402
from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface  # noqa: E402
from OCP.BRepGProp import BRepGProp  # noqa: E402
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer  # noqa: E402
from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Plane, GeomAbs_Sphere  # noqa: E402
from OCP.GProp import GProp_GProps  # noqa: E402
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED, TopAbs_VERTEX  # noqa: E402
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS  # noqa: E402
from paths import sources as published  # noqa: E402
from step2glb import Item, read_assembly  # noqa: E402

PITCH, THICK, TOOTH, LINE = 2.0, 1.38, 0.75, 0.254  # GT2 belt, mm
BACK = THICK - TOOTH - LINE  # from the smooth back to the pitch line
problems: list[str] = []


def r(v, n=3):
    if np.ndim(v):
        return [round(float(x), n) + 0.0 for x in v]
    return round(float(v), n) + 0.0


def unit(v):
    return np.asarray(v, float) / np.linalg.norm(v)


def faces(shape):
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        yield TopoDS.Face(ex.Current())
        ex.Next()


def at(world, p):
    return world[:3, :3] @ np.array([p.X(), p.Y(), p.Z()]) + world[:3, 3]


def turn(world, d):
    return world[:3, :3] @ np.array([d.X(), d.Y(), d.Z()])


class Machine:
    def __init__(self, items: list[Item]):
        self.items = [(i.node.path.split("/", 1)[-1], i) for i in items]

    def find(self, pattern: str) -> list[Item]:
        got = [i for path, i in self.items if re.search(pattern, path)]
        if not got:
            raise SystemExit(f"no part matches {pattern}")
        return got

    def one(self, pattern: str) -> Item:
        got = self.find(pattern)
        if len(got) != 1:
            raise SystemExit(f"{len(got)} parts match {pattern}: {[i.node.path for i in got][:4]}")
        return got[0]


class Swap:
    """Parts that take the place of some of the frame's, with the machine.toml beside their assembly."""

    def __init__(self, path: Path, sources: dict, frame: Path):
        asm, items = read_assembly(path, sources, frame)
        self.name, self.parts = asm["name"], Machine(items)
        self.spec = tomllib.loads((path.parent / "machine.toml").read_text(encoding="utf-8"))


def box(items: list[Item]):
    b = np.array([i.box() for i in items])
    return b[:, 0].min(0), b[:, 1].max(0)


# ---- Wheels ----


def spin(items: list[Item]):
    """The axis most of the parts' full round faces share: (point, direction, those faces)."""
    groups: list = []
    for i in items:
        for c in world_cylinders(i.node, i.world, 5.5):
            for g in groups:
                off = c.point - g[0]
                if abs(c.axis @ g[1]) > 0.9999 and np.linalg.norm(off - (off @ g[1]) * g[1]) < 0.02:
                    g[2].append(c)
                    break
            else:
                groups.append((c.point, c.axis, [c]))
    if not groups:
        raise SystemExit(f"{items[0].node.path}: nothing round in it")
    return max(groups, key=lambda g: sum(c.radius * c.length for c in g[2]))


def gear(items: list[Item], spec: dict, about: dict | None = None) -> dict:
    """A gear's axis, teeth and face. Its pitch radius comes from `module`, checked against the
    distance to the gear it meshes with. A ring gear is counted `about` its sun's axis, which only
    works if the two are concentric."""
    point, axis = (about["center"], about["axis"]) if about else spin(items)[:2]
    axis = axis * np.sign(axis @ np.array(spec["axis"], float))
    lo, hi = box(items)
    k = int(np.argmax(np.abs(axis)))
    middle = (lo + hi) / 2
    teeth = repeats(items, point, axis, spec.get("teeth"))
    out = {"center": point + axis * ((middle - point) @ axis), "axis": axis, "width": (hi - lo)[k], "teeth": teeth}
    if "module" in spec:
        out["radius"] = teeth * spec["module"] / 2
    return out


def tooth_gaps(items, point, axis, lo, hi) -> int:
    """Teeth, counted as equal round-bottomed gaps standing in a circle round the axis."""
    count: dict = {}
    for i in items:
        for c in world_cylinders(i.node, i.world):
            if not c.hole or abs(c.axis @ axis) < 0.9999:
                continue
            off = c.point - point
            d = np.linalg.norm(off - (off @ axis) * axis)
            if d > 2 and lo - 0.5 < off @ axis < hi + 0.5:
                key = (round(d, 1), round(c.radius, 1))
                count[key] = count.get(key, 0) + 1
    return max(count.values(), default=0)


def wheel(items: list[Item], axis_hint=None) -> dict:
    point, axis, round_faces = spin(items)
    if axis_hint is not None and axis @ np.array(axis_hint) < 0:
        axis = -axis
    span = [((c.point - point) @ axis - c.length / 2, (c.point - point) @ axis + c.length / 2, c)
            for c in round_faces]  # fmt: skip
    outer = [s for s in span if not s[2].hole]
    flange = max(s[2].radius for s in outer)
    rims = sorted((s[0], s[1]) for s in outer if s[2].radius > flange - 0.05)
    gaps = [(b[0] - a[1], a[1], b[0]) for a, b in zip(rims, rims[1:])]
    if gaps:
        width, lo, hi = max(gaps)
    else:  # no flanges
        lo, hi = rims[0]
        width = hi - lo
    run = [s[2].radius for s in outer if s[0] < hi - 0.2 and s[1] > lo + 0.2 and s[2].radius < flange - 0.05]
    out = {"center": point + axis * (lo + hi) / 2, "axis": axis, "width": width}
    if gaps:
        out["flange"] = flange
    teeth = tooth_gaps(items, point, axis, lo, hi)
    if teeth >= 9:
        out["teeth"] = teeth
    elif run or not gaps:
        out["radius"] = max(run or [flange])
    bores = [s[2].radius for s in span if s[2].hole]
    if bores:
        out["bore"] = 2 * min(bores)
    return out


def repeats(items, point, axis, want=None, lo=3, hi=130) -> int:
    """How many times a part repeats round its axis, from its corners: a gear's teeth. `want`: what they
    should be, for a gear with something finer on it, such as the groove that grips the filament. It counts
    only if one of the rings of corners repeats exactly that often."""
    pts = []
    for i in items:
        ex = TopExp_Explorer(i.node.part.shape, TopAbs_VERTEX)
        while ex.More():
            pts.append(at(i.world, BRep_Tool.Pnt_s(TopoDS.Vertex(ex.Current()))))
            ex.Next()
    off = np.unique(np.round(np.array(pts) - point, 3), axis=0)
    u = unit(np.cross(axis, [0.3, 0.5, 0.8]))
    v = np.cross(axis, u)
    x, y = off @ u, off @ v
    rings: dict = {}
    for radius, height, angle in zip(np.hypot(x, y), off @ axis, np.arctan2(y, x)):
        # CAD sizes are round numbers: keep them away from where rounding would split a ring.
        rings.setdefault((round(radius + 0.013, 1), round(height + 0.013, 1)), []).append(angle)
    most = max(map(len, rings.values()))
    found = 0
    # The ring with the most corners. One with a stray corner in it repeats nowhere: then the next one.
    for ring in sorted(rings.values(), key=len, reverse=True):
        if len(ring) < (most * 0.9 if want is None or not found else want):
            break
        angles = np.array(ring)
        for n in range(hi, lo - 1, -1):  # the finest turn that leaves the ring looking the same
            if len(angles) % n:
                continue
            miss = np.abs((angles[:, None] + 2 * np.pi / n - angles + np.pi) % (2 * np.pi) - np.pi)
            if miss.min(1).max() < 0.003:
                if want is None or n == want:
                    return n
                found = found or n
                break
    return found


def named_teeth(items) -> int | None:
    m = re.search(r"(\d+)(T\b| teeth)", " ".join(i.node.name for i in items))
    return int(m[1]) if m else None


# ---- Belts ----


def outline(item: Item, normal: np.ndarray) -> list[dict]:
    """The edges round the belt's flat side, in order, in the machine's axes."""
    best, size = None, 0.0
    for f in faces(item.node.part.shape):
        s = BRepAdaptor_Surface(f, True)
        if s.GetType() != GeomAbs_Plane or abs(turn(item.world, s.Plane().Axis().Direction()) @ normal) < 0.999:
            continue
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        if g.Mass() > size:
            best, size = f, g.Mass()
    out = []
    ex = BRepTools_WireExplorer(BRepTools.OuterWire_s(best), best)

    def place(p):
        p = at(item.world, p)
        return item.warp(p) if item.warp else p

    while ex.More():
        e = ex.Current()
        c = BRepAdaptor_Curve(e)
        a, b = c.FirstParameter(), c.LastParameter()
        if e.Orientation() == TopAbs_REVERSED:
            a, b = b, a
        p, m, q = (place(c.Value(t)) for t in (a, (a + b) / 2, b))
        edge = {"from": p, "to": q}
        if c.GetType() == GeomAbs_Circle:
            shift = item.warp.shift(at(item.world, c.Value((a + b) / 2)))[0] if item.warp else 0
            edge |= {"center": at(item.world, c.Circle().Location()) + shift, "radius": c.Circle().Radius(),
                     "left": np.cross(m - p, q - m) @ normal > 0}  # fmt: skip
        out.append(edge)
        ex.Next()
    return out


def trace(item: Item, normal: np.ndarray, wheels: dict) -> tuple[list, bool, float]:
    """(steps, loop, worst miss): the wheels a belt goes round, in order. A step is
    {wheel, left, before, after}: which way it curls and the straight edges either side."""
    edges = outline(item, normal)
    middle = np.mean(item.box(), 0)  # the outline is on one edge of the belt
    met, worst = [], 0.0
    for k, e in enumerate(edges):
        if "center" not in e:
            continue
        for wid, w in wheels.items():
            off = e["center"] - w["center"]
            flat = np.linalg.norm(off - (off @ normal) * normal)
            if flat < 0.3 and abs((middle - w["center"]) @ normal) < 2 and abs(w["axis"] @ normal) > 0.999:
                worst = max(worst, float(flat))
                if not met or met[-1]["wheel"] != wid or met[-1]["left"] != e["left"]:
                    met.append({"wheel": wid, "left": e["left"], "radius": e["radius"], "k": k})
                met[-1]["last"] = k
                break
    n = len(edges)
    for m in met:
        m["before"], m["after"] = edges[(m["k"] - 1) % n], edges[(m["last"] + 1) % n]
    if len(met) > 1 and met[0]["wheel"] == met[-1]["wheel"] and met[0]["left"] == met[-1]["left"]:
        met.pop()  # the outline starts in the middle of a curve
    names = [m["wheel"] for m in met]
    if len(set(names)) == len(names):
        return met, True, worst
    # An open belt's outline goes up one face and back down the other: read it once.
    half = len(met) // 2
    for s in range(len(met)):
        turned = met[s:] + met[:s]
        if [m["wheel"] for m in turned[:half]] == [m["wheel"] for m in turned[half:]][::-1]:
            if len({m["wheel"] for m in turned[:half]}) == half:
                return turned[:half], False, worst
    raise SystemExit(f"{item.node.path}: can't follow the belt: {names}")


def belt(spec: dict, m: Machine, wheels: dict, kinds: dict, edge_of) -> dict:
    item = m.one(spec["part"])
    normal = np.array(spec["normal"], float)
    steps, loop, worst = trace(item, normal, wheels)
    toothed = {s["left"] for s in steps if "teeth" in wheels[s["wheel"]]}
    if len(toothed) != 1:
        problems.append(f"belt {spec['id']}: its toothed wheels curl it both ways")
    curl = toothed.pop()
    if not loop and spec.get("start") and (steps[0]["wheel"] != spec["start"]):
        steps = [{**s, "left": not s["left"], "before": s["after"], "after": s["before"]} for s in steps[::-1]]
        curl = not curl
        if steps[0]["wheel"] != spec["start"]:
            problems.append(f"belt {spec['id']}: starts at {steps[0]['wheel']}, not {spec['start']}")
    path = []
    for s in steps:
        contact = "teeth" if s["left"] == curl else "back"
        w = wheels[s["wheel"]]
        if (contact == "teeth") != ("teeth" in w):
            problems.append(f"belt {spec['id']}: {contact} side on {s['wheel']}")
        path.append({"wheel": s["wheel"], "contact": contact})
    if not loop:
        for s, end in ((steps[0], "before"), (steps[-1], "after")):
            w = wheels[s["wheel"]]
            contact = "teeth" if s["left"] == curl else "back"
            pitch_r = w["teeth"] * PITCH / 2 / np.pi if contact == "teeth" else w["radius"] + BACK
            a, b = s[end]["from"], s[end]["to"]
            if np.linalg.norm(a - w["center"]) > np.linalg.norm(b - w["center"]):
                a, b = b, a
            along = unit(b - a)
            # The CAD's belt line is up to 0.3 mm off; put the end where the taut belt runs.
            off = a - w["center"]
            off = unit(off - (off @ along) * along - (off @ normal) * normal)
            line = w["center"] + off * pitch_r
            far = edge_of(spec, along) if spec.get("ends_at") else b @ along
            p = line + along * (far - line @ along)
            p += normal * ((w["center"] - p) @ normal)
            anchor = {"anchor": {"body": spec["ends_on"], "at": r(p)}}
            path.insert(0, anchor) if end == "before" else path.append(anchor)
    out = {"id": spec["id"], "label": spec["label"], "body": spec["body"], "normal": r(normal),
           "teeth_side": "left" if curl else "right", "width": r(np.ptp(np.array(item.box()) @ np.abs(normal))),
           "path": path, "nodes": [item.node.path]}  # fmt: skip
    print(f"  {spec['id']}: {'loop' if loop else 'open'}, {' > '.join(s['wheel'] for s in steps)}; "
          f"belt arcs within {worst:.2f} mm of the wheels")  # fmt: skip
    return out


# ---- Rails, joints, chains ----


def rail(item: Item) -> dict:
    lo, hi = item.box()
    axis = int(np.argmax(hi - lo))
    holes = [c for c in world_cylinders(item.node, item.world, 5) if c.hole and abs(c.axis[axis]) < 0.01]
    big, small = max(c.radius for c in holes), min(c.radius for c in holes)
    # The screw heads sink into the wide holes, on the side of the carriage.
    wide = np.mean([c.point for c in holes if c.radius > big - 0.1], 0)
    thin = np.mean([c.point for c in holes if c.radius < small + 0.1], 0)
    up = wide - thin
    up[axis] = 0
    k = int(np.argmax(np.abs(up)))
    up = np.eye(3)[k] * np.sign(up[k])
    start, end = (lo + hi) / 2, (lo + hi) / 2
    start[axis], end[axis] = lo[axis], hi[axis]
    face = lo[k] if up[k] > 0 else hi[k]
    start[k] = end[k] = face
    where = sorted({round(float(c.point[axis]), 2) for c in holes})
    return {"start": start, "end": end, "up": up, "length": float(hi[axis] - lo[axis]), "holes": where}


def ball(items: list[Item]) -> np.ndarray:
    for i in items:
        for f in faces(i.node.part.shape):
            s = BRepAdaptor_Surface(f, True)
            if s.GetType() == GeomAbs_Sphere:
                return at(i.world, s.Sphere().Location())
    raise SystemExit(f"{items[0].node.path}: no ball seat")


def flat_face(item: Item, color: str | None = None, area=(0, 1e9)):
    """(center, outward normal, box) of the biggest flat face, or the biggest in a color."""
    from finishes import srgb_hex

    best = None
    for f in faces(item.node.part.shape):
        s = BRepAdaptor_Surface(f, True)
        if s.GetType() != GeomAbs_Plane:
            continue
        c = item.node.part.face_colors.get(hash(f))
        if color and (c is None or not re.fullmatch(color, srgb_hex(c))):
            continue
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        if not area[0] <= g.Mass() <= area[1] or (best and g.Mass() <= best[0]):
            continue
        n = turn(item.world, s.Plane().Axis().Direction())
        if (f.Orientation() == TopAbs_REVERSED) == bool(s.Plane().Direct()):
            n = -n
        ex, pts = BRepTools_WireExplorer(BRepTools.OuterWire_s(f), f), []
        while ex.More():
            k = BRepAdaptor_Curve(ex.Current())
            pts += [at(item.world, k.Value(k.FirstParameter())), at(item.world, k.Value(k.LastParameter()))]
            ex.Next()
        best = (g.Mass(), at(item.world, g.CentreOfMass()), n, np.array(pts))
    if best is None:
        raise SystemExit(f"{item.node.path}: no such flat face")
    return best


def pins(item: Item, radii) -> dict:
    """A chain link's two pivots, from its pins and pin holes: {"hole": point, "post": point}."""
    out = {}
    for kind in ("hole", "post"):
        pts = [c for c in world_cylinders(item.node, item.world, 3)
               if (c.hole == (kind == "hole")) and min(abs(c.radius - x) for x in radii) < 0.06]  # fmt: skip
        if pts:
            out[kind] = np.mean([c.point for c in pts], 0)
    return out


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("frame", type=Path)
    ap.add_argument("-o", "--out", type=Path)
    args = ap.parse_args()
    own = tomllib.loads(args.frame.read_text(encoding="utf-8"))
    frame = args.frame.parent / own.get("like", args.frame.name)
    machine = frame.parent / tomllib.loads(frame.read_text(encoding="utf-8"))["machine"]
    spec = tomllib.loads(machine.read_text(encoding="utf-8"))
    sources = published()
    asm, items = read_assembly(frame, sources)
    top = args.frame.parent / own["toolhead"] if "toolhead" in own else machine.parent / spec["toolhead"]
    head, tool = read_assembly(top, sources)
    about = tomllib.loads((top.parent / "machine.toml").read_text(encoding="utf-8"))
    if "like" in about:  # another toolhead's, but for what this one says itself
        other = tomllib.loads((top.parent / about.pop("like")).read_text(encoding="utf-8"))
        about = {**other, **about}
    for own_body in about.pop("body", []):  # a toolhead without Tap says what these hold instead
        next(b for b in spec["body"] if b["id"] == own_body["id"]).update(own_body)
    for k, v in about.items():
        if isinstance(v, list) and v and isinstance(v[0], dict):
            spec[k] = spec.get(k, []) + [{**x, "in": "toolhead"} for x in v]
    swaps = [Swap(args.frame.parent / s, sources, frame) for s in own.get("swap", [])]
    without = sum((s.spec["without"] for s in swaps), list(about.get("without", [])))
    gone = set(about.get("without_chains", []))
    spec["chain"] = [c for c in spec.get("chain", []) if c["id"] not in gone]
    for b in spec["body"]:
        more = [n for s in swaps for x in s.spec.get("body", []) if x["id"] == b["id"] for n in x["nodes"]]
        if "nodes" in b:
            b["nodes"] = [n for n in b["nodes"] if n not in without] + more
    origin = np.array(asm["origin"])
    place = np.array(about.get("place", [0, 0, 0]), float)  # of the toolhead model's origin
    for i in tool:
        i.world = i.world.copy()
        i.world[:3, 3] += origin + place
    m, t = Machine(items), Machine(tool)
    both = {"machine": m, "toolhead": t}

    def parts(entry) -> list[Item]:
        return both[entry.get("in", "machine")].find(entry["parts"])

    wheels, shown = {}, []
    for w in spec["wheel"]:
        for v in expand(w, spec["corner"]):
            got = parts(v)
            g = gear(got, v) if v["kind"] == "gear" else wheel(got, v.get("axis"))
            name = named_teeth(got)
            if "teeth" not in g and name:  # a smooth model of a toothed pulley
                worked = 2 * np.pi * (g.pop("radius") + LINE) / PITCH
                g["teeth"] = round(worked)
                if abs(worked - g["teeth"]) > 0.3:
                    problems.append(f"wheel {v['id']}: radius gives {worked:.2f} teeth")
            if "teeth" in v and v["teeth"] != g.get("teeth"):
                problems.append(f"wheel {v['id']}: {g.get('teeth')} teeth measured, {v['teeth']} expected")
            if name and name != g.get("teeth"):
                problems.append(f"wheel {v['id']}: named {name}T but has {g.get('teeth')} teeth")
            wheels[v["id"]] = g
            order = ("id", "kind", "body")
            entry = {k: v[k] for k in order} | {"center": r(g["center"]), "axis": r(g["axis"], 5), "width": r(g["width"], 2)}
            entry |= {k: r(g[k]) if k != "teeth" else int(g[k]) for k in ("teeth", "radius", "flange", "bore") if k in g}
            entry |= {k: v[k] for k in ("shaft", "meshes_with", "internal", "filament") if k in v}
            if "planet" in v:
                sun = wheels[v["planet"]["sun"]]
                ring = gear(both[v["in"]].find(v["planet"]["ring"]), v, sun)
                entry["planet"] = {"sun": v["planet"]["sun"], "ring_teeth": ring["teeth"], "carrier": v["planet"]["carrier"]}
                apart = float(np.linalg.norm(np.cross(g["center"] - sun["center"], g["axis"])))
                if abs(apart - g["radius"] - sun["radius"]) > 0.3 or abs(ring["radius"] - apart - g["radius"]) > 0.3:
                    problems.append(f"wheel {v['id']}: {apart:.2f} mm from its sun doesn't fit the gears' sizes")
            more = [i for p in v.get("with", []) for i in both[v.get("in", "machine")].find(p)]
            entry["nodes"] = [i.node.path for i in got + more]
            shown.append(entry)
    print(f"{len(shown)} wheels")

    motors = []
    for mo in [v for x in spec["motor"] for v in expand(x, spec["corner"])]:
        point, axis, _ = spin(parts(mo))
        lo, hi = box(parts(mo))
        mid = (lo + hi) / 2
        if mo.get("pulley"):  # the shaft comes out on the pulley's side
            to = wheels[mo["pulley"]]["center"]
            off = to - point
            miss = float(np.linalg.norm(off - (off @ axis) * axis))
            if miss > 0.1:
                problems.append(f"motor {mo['id']}: its pulley is {miss:.2f} mm off the shaft's axis")
            axis = axis * np.sign((to - mid) @ axis)
        elif axis @ np.array(mo["axis"]) < 0:
            axis = -axis
        center = point + axis * ((mid - point) @ axis)
        motors.append({"id": mo["id"], "body": mo["body"], "center": r(center), "axis": r(axis, 5),
                       **({"turns": mo["turns"]} if "turns" in mo else {})})  # fmt: skip

    # Where the belts go into the X carriage: the side faces of the toolhead's fixed part.
    clamp_lo, clamp_hi = box(t.find(about["belt_clamp"]))

    def edge_of(_, along):
        k = int(np.argmax(np.abs(along)))
        # The belt comes in from the wheel, so it reaches the near side first.
        return float(clamp_lo[k] if along[k] > 0 else clamp_hi[k]) * np.sign(along[k])

    belts = [belt(v, m, wheels, {}, edge_of) for b in spec["belt"] for v in expand(b, spec["corner"])]
    # Only now: the CAD's belts, which the paths above come from, go round the wheels it was drawn with.
    for s in swaps:
        for w in s.spec.get("wheel", []):
            got = s.parts.find(w["parts"])
            g = wheel(got, w.get("axis"))
            entry = next(x for x in shown if x["id"] == w["id"])
            by = g["center"] - wheels[w["id"]]["center"]
            print(f"  {w['id']}: {np.round(by, 2).tolist()} mm from the stock one")
            if abs(g["radius"] - wheels[w["id"]]["radius"]) > 0.05 or abs(by[int(np.argmax(np.abs(g["axis"])))]) > 0.1:
                problems.append(f"wheel {w['id']}: the swapped one doesn't fit the belt")
            entry |= {"center": r(g["center"]), "nodes": [i.node.path for i in got]}

    rails, carriages, lengths = [], [], {}
    for x in [v for y in spec["rail"] for v in expand(y, spec["corner"])]:
        item = both[x.get("in", "machine")].one(x["part"])
        g = rail(item)
        lengths[x["id"]] = (g["length"], len(g["holes"]))
        rails.append({"id": x["id"], "body": x["body"], "start": r(g["start"]), "end": r(g["end"]),
                      "up": r(g["up"]), "size": x["size"], "nodes": [item.node.path]})  # fmt: skip
        blocks = both[x.get("in", "machine")].find(x["block"])
        lo, hi = box(blocks)
        folder = prefix([b.node.path for b in blocks])
        k = int(np.argmax(np.abs(g["end"] - g["start"])))
        center = (lo + hi) / 2
        for j in range(3):  # on the rail's line, except for its height
            if j != k and not g["up"][j]:
                if abs(center[j] - g["start"][j]) > 0.3:
                    problems.append(f"carriage {x['carriage']}: {center[j] - g['start'][j]:.2f} mm off its rail")
                center[j] = g["start"][j]
        carriages.append({"id": x["carriage"], "rail": x["id"], "body": x["rides"], "center": r(center),
                          "size": x["size"] + "H", "nodes": folder})  # fmt: skip
        room = float(hi[k] - lo[k])
        lengths[x["id"]] += (g["length"] - room, float(center[k] - g["start"][k] - room / 2) if g["end"][k] > g["start"][k] else 0)

    corners = []
    for c in spec["corner"]:
        corners.append({"id": f"z{c['n']}", "motor": "stepper_z" + (str(c["n"]) if c["n"] else ""),
                        "at": r(ball(m.find(re.escape(c["joint"]) + "/Z Bearing Block Bottom")))})  # fmt: skip

    fans = []
    for f in spec.get("fan", []):
        got = parts(f)
        point, axis, cyl = spin(got)
        lo, hi = box(got)
        if axis @ np.array(f["axis"]) < 0:
            axis = -axis
        center = point + axis * (((lo + hi) / 2 - point) @ axis)
        k = int(np.argmax(np.abs(axis)))
        wide = float(max(np.delete(hi - lo, k))) / 2
        fans.append({k2: f[k2] for k2 in ("id", "stream", "body", "kind") if k2 in f}
                    | {"center": r(center), "axis": r(unit(np.round(axis, 5)), 5), "radius": r(f.get("radius", wide)),
                       "depth": r(f.get("depth", (hi - lo)[k]))}
                    | {k2: f[k2] for k2 in ("hub_radius", "blades", "max_rpm") if k2 in f}
                    | ({"nodes": [i.node.path for i in got]} if f.get("impeller", True) else {}))  # fmt: skip

    lights = []
    for x in spec.get("light", []):
        item = both[x.get("in", "machine")].one(x["part"])
        _, c, n, pts = flat_face(item, area=x["area"])
        out = {"stream": x["stream"], "index": x["index"], "body": x["body"], "center": r(c - n * x["thick"]),
               "normal": r(-n, 4), "size": x["size"], "nodes": [i.node.path for p in x.get("lit", []) for i in t.find(p)]}  # fmt: skip
        if not out["nodes"]:
            del out["nodes"]
        lights.append(out)

    displays = []
    for x in spec.get("display", []):
        _, c, n, pts = flat_face(m.one(x["part"]), area=x["area"])
        up = np.array(x["up"], float)
        up = unit(up - (up @ n) * n)
        side = np.cross(up, n)
        wh = [float(np.ptp(pts @ side)), float(np.ptp(pts @ up))]
        displays.append({"id": x["id"], "body": x["body"], "center": r(c + n * 0.05), "normal": r(n, 4), "up": r(up, 4),
                         "size": r(wh, 1), **({"backlight": x["backlight"]} if "backlight" in x else {})})  # fmt: skip

    build = [float(v) for v in asm["build"]]
    tip = origin + place + np.array(about.get("nozzle", [0, 0, 0]), float)
    chains = [chain(x, items) for x in spec.get("chain", []) if x.get("kind", "chain") == "chain"]
    drawn = tomllib.loads(machine.read_text(encoding="utf-8")).get("chain", [])
    for x in [x for x in spec.get("chain", []) if x.get("kind", "chain") != "chain"]:
        if "at" in x["from"]:
            start = np.array(x["from"]["at"], float)
        else:
            beside = next(c for c in drawn if c["id"] == x["from"]["beside"])
            start = np.array(chain(beside, items)["to"]["at"]) + x["from"]["offset"]
        end = origin + place + np.array(x["to"]["at"], float)
        far = max(np.linalg.norm(end + [cx - tip[0], cy - tip[1], 0] - start) for cx in (0, build[0]) for cy in (0, build[1]))
        chains.append({"id": x["id"], "kind": x["kind"],
                       "from": {"body": x["from"]["body"], "at": r(start), "dir": x["from"]["dir"]},
                       "to": {"body": x["to"]["body"], "at": r(end), "dir": x["to"]["dir"]},
                       "length": round(far * x["slack"] / 10) * 10.0, "width": float(x["width"]),
                       **({"bend_radius": float(x["bend"])} if "bend" in x else {})})  # fmt: skip
    hot = [{"stream": h["stream"], "part": h["part"], "body": h["body"],
            "nodes": [i.node.path for i in parts(h)]} for h in spec.get("hot", [])]  # fmt: skip

    files = [f"{n}.glb" for n in (asm["name"], head["name"], *(s.name for s in swaps))]
    left_out = {"without": without} if without else {}
    moved = {"place": {f"{head['name']}.glb": r(place)}} if place.any() else {}
    out = {"$schema": "../voron24/structure.schema.json", "schema": 1, "printer": own["name"],
           "source": spec["source"].replace("toolhead-galileo2;", f"{top.parent.name};"),
           "model": {"files": files, **moved, **left_out, "origin": r(origin)},
           "pose": {"xyz": r(tip), "tap": 0}, "build": {"min": [0, 0, 0], "max": build},
           "nozzle": {"body": "toolhead", "at": r(tip)}, "corners": corners, "bodies": spec["body"],
           "motors": motors, "wheels": shown, "belts": belts, "rails": rails, "carriages": carriages,
           "fans": fans, "chains": chains, "lights": lights, "displays": displays, "hot": hot}  # fmt: skip
    for entry in [*fans, *lights]:  # a config can have other names for them than these
        name = own.get("streams", {}).get(entry.get("stream", entry.get("id")))
        if name:
            entry["stream"] = name
    path = args.out or args.frame.parent / "structure.json"
    path.write_text(dump(out), encoding="utf-8", newline="\n")
    for k, (length, holes, free, before) in lengths.items():
        print(f"  {k}: {length:.0f} mm, {holes} holes, block can move {free:.1f} mm, is {before:.1f} from the start")
    print(f"{path.name}: {len(motors)} motors, {len(shown)} wheels, {len(belts)} belts, "
          f"{len(rails)} rails, {len(chains)} chains")  # fmt: skip
    for p in problems:
        print("WRONG", p)
    sys.exit(1 if problems else 0)


def chain(x: dict, items: list[Item]) -> dict:
    """Ends, length and fold of a cable chain, from its links' pivots."""
    normal = np.array(x["normal"], float)
    ends = []
    for key in ("from", "to"):
        pts = [p for i in items if i.group == x[key]["end"] for p in cable.pivots(i, normal).values()]
        if len(pts) != 1:
            raise SystemExit(f"chain {x['id']}: {len(pts)} pivots in {x[key]['end']}, need 1")
        ends.append(pts[0])
    links = cable.ordered([i for i in items if i.group == x["links"]], normal, ends[0])
    pitch = float(np.median([np.linalg.norm(k.b - k.a) for k in links]))
    steps = [float(np.linalg.norm(p.b - q.a)) for p, q in zip(links, links[1:])]
    miss = max([*steps, float(np.linalg.norm(links[0].a - ends[0])), float(np.linalg.norm(links[-1].b - ends[1]))])
    if miss > 0.5:
        problems.append(f"chain {x['id']}: links up to {miss:.2f} mm apart")
    ways = [unit(np.round(links[0].b - links[0].a, 1)), unit(np.round(links[-1].a - links[-1].b, 1))]
    gap = ends[1] - ends[0]
    across = float(np.linalg.norm(gap - (gap @ ways[0]) * ways[0] - (gap @ normal) * normal))
    turn = [unit(q.b - q.a) @ unit(p.b - p.a) for p, q in zip(links, links[1:])]
    flat = 1 + int(np.argmax([min(p, q) for p, q in zip(turn, turn[1:])]))  # a link in a straight run
    size = np.ptp(np.array(links[flat].item.box()), 0)
    k, along = int(np.argmax(np.abs(normal))), int(np.argmax(np.abs(links[flat].b - links[flat].a)))
    print(f"  {x['id']}: {len(links)} links of {pitch:.2f} mm, fold radius {across / 2:.1f}, joints within {miss:.2f} mm")
    out = {"id": x["id"], "kind": "chain"}
    for key, at_, way in zip(("from", "to"), ends, ways):
        out[key] = {"body": x[key]["body"], "at": r(at_), "dir": r(way, 4)}
    return out | {"length": r(len(links) * pitch, 1), "bend_radius": r(across / 2, 2), "width": r(size[k], 1),
                  "height": r(size[3 - k - along], 1), "pitch": r(pitch, 2),
                  "nodes": [k.item.node.path for k in links], "link_node": links[flat].item.node.path}  # fmt: skip


def prefix(paths: list[str]) -> list[str]:
    """One path that stands for all, if they're everything under one group; else each."""
    if len(paths) == 1:
        return paths
    folder = {p.rpartition("/")[0] for p in paths}
    return [folder.pop()] if len(folder) == 1 else paths


def expand(entry: dict, corners: list[dict]) -> list[dict]:
    """An entry with `each_corner` stands for four: {drive}, {id} and so on are filled in."""
    if not entry.get("each_corner"):
        return [entry]
    out = []
    for c in corners:
        names = {k: str(v) for k, v in c.items()} | {"motor": "stepper_z" + (str(c["n"]) if c["n"] else "")}
        quoted = {k: re.escape(v) for k, v in names.items()}

        def fill(v, key=""):
            if isinstance(v, str):
                table = quoted if key in ("parts", "part", "block", "with") else names
                return re.sub(r"\{(\w+)\}", lambda k: table[k[1]] if k[1] in table else k[0], v)
            if isinstance(v, list):
                return [fill(x, key) for x in v]
            return v

        out.append({k: fill(v, k) for k, v in entry.items() if k != "each_corner"})
        if entry.get("outward"):
            out[-1]["axis"] = c["outward"]
    return out


def dump(v, indent=0) -> str:
    """JSON with short lists and objects on one line."""
    flat = json.dumps(v, ensure_ascii=False)
    if len(flat) + indent < 150 and not (indent == 0):
        return flat
    pad = " " * (indent + 1)
    if isinstance(v, dict):
        rows = [f"{pad}{json.dumps(k)}: {dump(x, indent + 1)}" for k, x in v.items()]
        return "{\n" + ",\n".join(rows) + "\n" + " " * indent + "}" + ("\n" if indent == 0 else "")
    if isinstance(v, list):
        return "[\n" + ",\n".join(pad + dump(x, indent + 1) for x in v) + "\n" + " " * indent + "]"
    return flat


if __name__ == "__main__":
    main()
