"""Small geometry helpers on Open CASCADE shapes. Everything is in mm, in CAD axes."""

import atexit
import json
import os
from dataclasses import dataclass

import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.gp import gp_Trsf
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS
from paths import LOCAL

_boxes: dict = {}
_known: dict[str, list] = {}  # exact boxes are slow to work out, so they're kept on disk
_CACHE = LOCAL / "cad-cache" / "boxes.json"


def _exact_box(key: str, shape) -> tuple[np.ndarray, np.ndarray]:
    """Box of a shape's exact surfaces. `key` starts with the CAD file's fingerprint."""
    if not _known:
        _known[""] = []
        if _CACHE.exists():
            _known.update(json.loads(_CACHE.read_text(encoding="utf-8")))
        atexit.register(_keep)
    keep = "+" not in key  # made here, not read from a file
    if keep and key in _known:
        return np.array(_known[key][0], float), np.array(_known[key][1], float)
    b = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, b, False, False)
    if b.IsVoid():
        return np.full(3, np.nan), np.full(3, np.nan)
    lo, hi = b.CornerMin(), b.CornerMax()
    out = [[lo.X(), lo.Y(), lo.Z()], [hi.X(), hi.Y(), hi.Z()]]
    if keep:
        _known[key] = out
        _known[""] = [1]  # something new to write
    return np.array(out[0]), np.array(out[1])


def _keep() -> None:
    if _known.get("") and _CACHE.parent.exists():
        new = _CACHE.with_suffix(f".{os.getpid()}.tmp")
        new.write_text(json.dumps({**_known, "": []}), encoding="utf-8")
        new.replace(_CACHE)
_cylinders: dict[str, list] = {}


def part_box(part) -> tuple[np.ndarray, np.ndarray]:
    """The part's own bounding box, from its exact surfaces."""
    if part.key not in _boxes:
        _boxes[part.key] = _exact_box(part.key, part.shape)
    return _boxes[part.key]


def turned_box(part, turn: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The part's box after a rotation. Square turns swap sides; others are measured again,
    because the box of a tilted box is bigger than the box of the tilted part."""
    a, b = part_box(part)
    if not np.isfinite(a).all():
        return a, b
    if (np.abs(np.abs(turn) - np.round(np.abs(turn))) < 1e-6).all():
        p, q = turn @ a, turn @ b
        return np.minimum(p, q), np.maximum(p, q)
    key = (part.key, np.round(turn, 7).tobytes())
    if key not in _boxes:
        t = gp_Trsf()
        t.SetValues(*(float(v) for row in turn for v in (*row, 0.0)))
        name = f"{part.key}|{','.join(f'{v:.6f}' for v in turn.flat)}"
        _boxes[key] = _exact_box(name, part.shape.Moved(TopLoc_Location(t)))
    return _boxes[key]


def bbox(node, world: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Box around a node and everything under it, in the axes `world` leads to."""
    lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
    stack = [(node, world)]
    while stack:
        n, w = stack.pop()
        if n.part:
            a, b = turned_box(n.part, w[:3, :3])
            if np.isfinite(a).all():
                lo, hi = np.minimum(lo, a + w[:3, 3]), np.maximum(hi, b + w[:3, 3])
        stack += [(c, w @ c.local) for c in n.children]
    return lo, hi


@dataclass
class Cylinder:
    """Cylindrical faces of one part that share an axis and radius."""

    point: np.ndarray  # middle of the cylinder, on its axis
    axis: np.ndarray  # unit vector
    radius: float
    length: float  # extent along the axis
    turn: float  # how much of the circle the faces cover, radians (full = 2 pi)
    hole: bool  # True if the material is outside it


def cylinders(part, min_turn: float = 0.0) -> list[Cylinder]:
    """Cylinders of a part in its own axes, joining split faces. Cached per part."""
    if part.key not in _cylinders:
        _cylinders[part.key] = _find_cylinders(part.shape)
    return [c for c in _cylinders[part.key] if c.turn >= min_turn]


def _find_cylinders(shape) -> list[Cylinder]:
    raw = []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        face = TopoDS.Face(ex.Current())
        ex.Next()
        s = BRepAdaptor_Surface(face, True)
        if s.GetType() != GeomAbs_Cylinder:
            continue
        c = s.Cylinder()
        o, d = c.Axis().Location(), c.Axis().Direction()
        o, d = np.array([o.X(), o.Y(), o.Z()]), np.array([d.X(), d.Y(), d.Z()])
        # Outside of the material is along the surface normal, unless the face is reversed.
        # The normal of a left-handed cylinder points at its axis.
        hole = (face.Orientation() == TopAbs_REVERSED) == bool(c.Direct())
        v0, v1 = s.FirstVParameter(), s.LastVParameter()
        turn = s.LastUParameter() - s.FirstUParameter()
        # Same axis written two ways must compare equal: point it the same way, and use the
        # point nearest the origin.
        k = np.argmax(np.abs(d) > 1e-6)
        if d[k] < 0:
            d, v0, v1 = -d, -v1, -v0
        along = float(o @ d)
        raw.append((o - along * d, d, c.Radius(), v0 + along, v1 + along, turn, hole))
    groups: dict = {}
    for o, d, r, a, b, turn, hole in raw:
        key = (*np.round(o, 2), *np.round(d, 3), round(r, 2), hole)
        groups.setdefault(key, []).append((o, d, r, a, b, turn))
    out = []
    for key, g in groups.items():
        # Faces far apart on the same line are different holes.
        g.sort(key=lambda x: x[3])
        runs = [[g[0]]]
        for x in g[1:]:
            if x[3] <= max(y[4] for y in runs[-1]) + 0.05:
                runs[-1].append(x)
            else:
                runs.append([x])
        for run in runs:
            o, d, r = run[0][:3]
            a, b = min(x[3] for x in run), max(x[4] for x in run)
            area = sum((x[4] - x[3]) * x[5] for x in run)
            out.append(Cylinder(o + d * (a + b) / 2, d, r, b - a, area / max(b - a, 1e-9), key[-1]))
    return out


def world_cylinders(node, world, min_turn: float = 0.0) -> list[Cylinder]:
    r, t = world[:3, :3], world[:3, 3]
    return [Cylinder(r @ c.point + t, r @ c.axis, c.radius, c.length, c.turn, c.hole)
            for c in cylinders(node.part, min_turn)]  # fmt: skip
