"""Turn a machine drawn in one size into another. The rules are in its assembly.toml, the sizes in
the frame.toml files that name it.

A part does one of these things:
- moves, by a share of the growth that depends on which zone of the machine it's in;
- stretches: everything past a cut plane moves along, so ends and holes keep their shape. To get
  shorter, a band past the plane is taken out, which must hold no corner or hole;
- for rails: gets a piece of its own middle inserted or taken out, a whole number of holes long,
  with the rest added to both ends, as rails are sold;
- for things cut from stock, such as DIN rail: the same, but trimmed at the far end;
- for a pattern that repeats, such as a skirt's honeycomb: loses whole repeats (`cut_out`), or is
  squeezed between two planes (`squeeze`).
"""

import re
from dataclasses import dataclass

import numpy as np
from geometry import bbox, cylinders
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
from OCP.gp import gp_Pnt, gp_Trsf, gp_Vec
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from xcaf import Node, Part

AXES = "xyz"


@dataclass(frozen=True)
class Warp:
    """Moves points in the machine's axes. cuts[axis] = ((from, to, mm), ...): points past `to` move
    by mm, points between by part of it. With from = to it's a clean cut."""

    cuts: tuple

    def shift(self, p: np.ndarray) -> np.ndarray:
        p = np.atleast_2d(p)
        out = np.zeros_like(p, float)
        for axis, cuts in enumerate(self.cuts):
            for a, b, mm in cuts:
                out[:, axis] += np.clip((p[:, axis] - a) / (b - a), 0, 1) * mm if b > a else np.where(p[:, axis] > a, mm, 0.0)
        return out

    def __call__(self, p: np.ndarray) -> np.ndarray:
        return p + self.shift(p).reshape(np.shape(p))

    def normals(self, p: np.ndarray, n: np.ndarray) -> np.ndarray:
        """Surface normals after the move: squeezing a slope makes it steeper."""
        n = n.copy()
        for axis, cuts in enumerate(self.cuts):
            for a, b, mm in cuts:
                if b > a:
                    inside = (p[:, axis] >= a) & (p[:, axis] <= b)
                    n[inside, axis] /= 1 + mm / (b - a)
        return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)

    def lost(self, p: np.ndarray) -> np.ndarray:
        """Points inside a band that a cut takes out. There should be none."""
        hit = np.zeros(len(p), bool)
        for axis, cuts in enumerate(self.cuts):
            for a, b, mm in cuts:
                if a == b and mm < 0:
                    hit |= (p[:, axis] > a + 0.01) & (p[:, axis] < a - mm - 0.01)
        return p[hit]

    def moved(self, by: np.ndarray) -> "Warp":
        return Warp(tuple(tuple((a + by[i], b + by[i], mm) for a, b, mm in c) for i, c in enumerate(self.cuts)))


class Resize:
    def __init__(self, spec: dict, grow):
        self.grow = np.array(grow, float)
        self.spec = spec
        self.zones = self._warp({a: [(c, 0.5) for c in cs] for a, cs in spec["cuts"].items()})
        # Where long parts are cut open. Getting shorter needs clear room past the plane.
        planes = {a: spec["shrink"][a] if g < 0 else spec["cuts"][a] for a, g in zip(AXES, self.grow)}
        self.long = self._warp({a: [(c, 0.5) for c in cs] for a, cs in planes.items()})
        self.stretch = re.compile("|".join(spec["stretch"]))
        self.rails = [(re.compile(k), v) for k, v in spec["rails"].items()]
        self.stock = [(re.compile(k), v) for k, v in spec.get("stock", {}).items()]

    def __bool__(self) -> bool:
        return bool(self.grow.any())

    def _warp(self, by_axis: dict) -> Warp:
        return Warp(tuple(tuple((float(c), float(c), f * g) for c, f in by_axis.get(a, []) if g)
                          for a, g in zip(AXES, self.grow)))  # fmt: skip

    def pitch(self, path: str):
        return next((v for k, v in self.rails if k.search(path)), None)

    def apply(self, path: str, node: Node, world: np.ndarray, use: dict):
        """(node, world, warp) for a part of the other machine."""
        lo, hi = bbox(node, world)
        cuts = next((v for k, v in use.get("stretch_by", {}).items() if re.search(k, path)), None)
        if (self.grow < 0).any():
            cuts = next((v for k, v in use.get("shrink_by", {}).items() if re.search(k, path)), cuts)
        squeeze = next((v for k, v in use.get("squeeze", {}).items() if re.search(k, path)), None)
        fixed = self._fixed(path, use)
        axis = int(np.argmax(hi - lo))
        stock = next((v for k, v in self.stock if k.search(path)), None)
        if pitch := self.pitch(path) or stock:
            node = lengthen(node, world, pitch, float(self.grow[axis]), trim=stock is not None)
            hi = np.where(hi - lo > 100, lo, hi)  # placed by the end that stays
        elif cut := next((v for k, v in use.get("cut_out", {}).items() if re.search(k, path)), None):
            node = without(node, world, AXES.index(cut["axis"]), cut)
        elif squeeze is None and (cuts is not None or self.stretch.search(path)):
            warp = self.long if cuts is None else self._warp(cuts)
            if fixed:
                warp = Warp(tuple(() if fixed.get(a) is not None else c for a, c in zip(AXES, warp.cuts)))
            move = np.array([(fixed.get(a) or 0.0) * g for a, g in zip(AXES, self.grow)])
            return node, _moved(world, move), warp.moved(move)
        move = self.zones.shift((lo + hi) / 2)[0]
        for i, a in enumerate(AXES):
            if fixed.get(a) is not None:
                move[i] = fixed[a] * self.grow[i]
        # `place` is for parts that follow something of another size: shares below and above the
        # middle of the machine.
        for k, by in use.get("place", {}).items():
            if re.search(k, path):
                for a, (near, far) in by.items():
                    i = AXES.index(a)
                    middle = sum(self.spec["cuts"][a]) / 2
                    move[i] = (far if (lo + hi)[i] / 2 > middle else near) * self.grow[i]
        warp = None
        if squeeze:
            warp = Warp(tuple(tuple(tuple(map(float, c)) for c in squeeze.get(a, [])) for a in AXES)).moved(move)
        return node, _moved(world, move), warp

    def _fixed(self, path: str, use: dict) -> dict:
        """Zones set by hand; later patterns win."""
        out: dict = {}
        for k, v in use.get("zone", {}).items():
            if re.search(k, path):
                out.update(v)
        return out


def _moved(world, move):
    out = world.copy()
    out[:3, 3] += move
    return out


def _box(lo, hi):
    return BRepPrimAPI_MakeBox(gp_Pnt(*map(float, lo)), gp_Pnt(*map(float, hi))).Shape()


def _translate(shape, v):
    t = gp_Trsf()
    t.SetTranslation(gp_Vec(*map(float, v)))
    return BRepBuilderAPI_Transform(shape, t, True).Shape()


def _slab(shape, lo, hi, axis: int, a: float | None, b: float | None, shift: float = 0.0):
    """The part of a shape between two planes, moved along the axis."""
    p, q = lo - 1, hi + 1
    if a is not None:
        p[axis] = a
    if b is not None:
        q[axis] = b
    out = BRepAlgoAPI_Common(shape, _box(p, q)).Shape()
    return _translate(out, np.eye(3)[axis] * shift) if shift else out


def _join(shapes: list):
    whole = shapes[0]
    for s in shapes[1:]:
        whole = BRepAlgoAPI_Fuse(whole, s).Shape()
    clean = ShapeUpgrade_UnifySameDomain(whole, True, True, True)
    clean.Build()
    return clean.Shape()


def _insert(shape, lo, hi, axis: int, at: float, step: float, times: int):
    """Repeat the `step` mm before the plane `at`, `times` more times. Negative: take them out after it."""
    if times < 0:
        return _join([_slab(shape, lo, hi, axis, None, at), _slab(shape, lo, hi, axis, at - times * step, None, times * step)])
    parts = [_slab(shape, lo, hi, axis, None, at)]
    most = 5
    done = 0
    while done < times:
        n = min(most, times - done)
        parts.append(_slab(shape, lo, hi, axis, at - n * step, at, (done + n) * step))
        done += n
    return _join([*parts, _slab(shape, lo, hi, axis, at, None, times * step)])


def split_growth(grow: float, pitch: float) -> tuple[int, float]:
    """A rail's growth as whole holes and what's added to each end: rails are sold with 15 mm ends
    when the length isn't a whole number of holes."""
    n = int(np.floor(grow / pitch + 1e-6))
    return n, (grow - n * pitch) / 2


def joint(lo: float, hi: float, pitch: float, holes: int) -> float:
    """The plane between two holes where a rail is opened: its middle, or the start of the piece in
    the middle that comes out (holes start half a pitch in)."""
    mid = (hi - lo) / 2 + min(holes, 0) * pitch / 2
    return lo + pitch * int(mid / pitch + 1e-6)


_made: dict = {}


def lengthen(node: Node, world: np.ndarray, pitch: float, grow: float, trim: bool = False) -> Node:
    """A rail `grow` mm longer (or shorter), holes on the same pitch."""
    if abs(grow) < 1e-9:
        return node
    lo, hi = bbox(node, np.eye(4))
    axis = int(np.argmax(hi - lo))
    # The end that stays has to be the low one in the machine's axes, whichever way the part lies.
    way = world[:3, axis]
    up = bool(way[np.argmax(np.abs(way))] > 0)
    key = (node.part.key, up, grow)
    if key not in _made:
        shape, along = node.part.shape, np.eye(3)[axis]
        holes, end = split_growth(grow, pitch)
        if trim:
            holes, end = int(np.ceil(grow / pitch - 1e-6)), 0.0
        shape = _insert(shape, lo, hi, axis, joint(lo[axis], hi[axis], pitch, holes), pitch, holes) if holes else shape
        top = hi + along * holes * pitch
        if trim:
            far = (None, hi[axis] + grow) if up else (top[axis] - (hi - lo)[axis] - grow, None)
            shape = _slab(shape, lo, top, axis, *far)
            if not up:
                shape = _translate(shape, along * (hi[axis] - top[axis]))
        elif end > 1e-6:
            if end > 6:
                raise SystemExit(f"{node.path}: {end} mm on each end is more than a hole's distance")
            for at in (top[axis] - 6 + end, lo[axis] + 6):
                shape = _insert(shape, lo, top + along * 2 * end, axis, at, end, 1)
            if not up:
                shape = _translate(shape, -along * grow)
        elif not up:
            shape = _translate(shape, -along * grow)
        part = Part(f"{node.part.key}+{grow:g}{'u' if up else 'd'}", node.part.name, shape, node.part.color)
        if not trim:
            got, had = (len({round(float(c.point[axis]), 1) for c in cylinders(p, 5) if c.hole and abs(c.axis[axis]) < 0.01})
                        for p in (part, node.part))  # fmt: skip
            if got != had + holes:
                raise SystemExit(f"{node.path}: {got} holes after resizing, had {had}, expected {had + holes}")
        _made[key] = part
    return Node(node.name, node.path, node.local, _made[key], node.color)


def without(node: Node, world: np.ndarray, axis: int, cut: dict) -> Node:
    """A part with the `mm` past plane `at` taken out and closed up, or only what's between the two
    planes of `keep`. Planes and axis are the machine's."""
    row = world[axis, :3]
    own = int(np.argmax(np.abs(row)))
    if abs(row[own]) < 0.9999:
        raise SystemExit(f"{node.path}: can't cut a part that's tilted to the cut")
    planes = cut.get("keep") or (cut["at"], cut["at"] + cut["mm"])
    key = (node.part.key, axis, "keep" in cut, *planes, world.tobytes())
    if key not in _made:
        lo, hi = bbox(node, np.eye(4))
        a, b = sorted((v - world[axis, 3]) * row[own] for v in planes)
        if "keep" in cut:
            shape = _slab(node.part.shape, lo, hi, own, a, b)
        else:
            stay = row[own] > 0  # the machine's low side stays where it is
            shape = _join([_slab(node.part.shape, lo, hi, own, None, a, 0 if stay else b - a),
                           _slab(node.part.shape, lo, hi, own, b, None, a - b if stay else 0)])  # fmt: skip
        name = f"{node.part.key}+{'keep' if 'keep' in cut else 'cut'}{planes[0]:g}-{planes[1]:g}"
        _made[key] = Part(name, node.part.name, shape, node.part.color)
    return Node(node.name, node.path, node.local, _made[key], node.color)


SCREWS = re.compile(r"M3x\d+ SHCS|T-nut", re.I)


def rail_screws(items: list, resize: Resize, before: dict, copy) -> tuple[list, list]:
    """Move the screws and nuts along each rail with the rail's halves. A longer rail gets copies of
    them in the gap, at every second hole. `before` holds each item's box in the drawn size.
    Returns the copies, and the ones a shorter rail has no room for."""
    new, gone = [], []
    for rail in [i for i in items if resize.pitch(i.node.path)]:
        pitch = resize.pitch(rail.node.path)
        lo, hi = before[id(rail)]
        axis = int(np.argmax(hi - lo))
        grow = float(resize.grow[axis])
        if not grow:
            continue
        cross = [a for a in range(3) if a != axis]
        holes, end = split_growth(grow, pitch)
        m = joint(lo[axis], hi[axis], pitch, holes)
        near = []
        for i in items:
            if not SCREWS.search(i.node.name):
                continue
            c = sum(before[id(i)]) / 2
            along = (c[axis] - lo[axis]) % pitch - pitch / 2  # from the nearest hole
            off = np.abs(c - (lo + hi) / 2)[cross]
            if lo[axis] < c[axis] < hi[axis] and abs(along) < 3 and min(off) < 0.6 and max(off) < 10:
                near.append((c[axis], i))
        for at, i in near:
            if holes < 0 and m < at < m - holes * pitch:
                gone.append(i)
                continue
            i.world = i.world.copy()
            i.world[axis, 3] += (grow - end if at > m else end) - (sum(bbox(i.node, i.world))[axis] / 2 - at)
        for kind in (r"SHCS", r"T-nut"):
            below = [x for x in near if x[0] < m and re.search(kind, x[1].node.name, re.I)]
            if not below:
                raise SystemExit(f"{rail.node.path}: no {kind} found along it")
            last = max(below, key=lambda x: x[0])[1]
            for n, step in enumerate(range(2, holes + 1, 2), 1):
                new.append(copy(last, axis, step * pitch, n))
    return new, gone
