"""Find parts that are the same shape stored in different coordinates.

CAD exports often write every screw of a kind as a shape of its own, turned and moved. `Shared`
finds the turn and move between two such shapes, so all of them can use one mesh. It only accepts
a match if every corner, edge middle and face center lands within 2 microns, in the same order,
so mirrored or merely similar parts never match.
"""

import numpy as np
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Curve
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_VERTEX
from OCP.TopExp import TopExp_Explorer
from OCP.TopoDS import TopoDS

TOLERANCE = 0.002  # mm


def _each(shape, kind):
    ex = TopExp_Explorer(shape, kind)
    while ex.More():
        yield ex.Current()
        ex.Next()


def marks(shape) -> tuple[np.ndarray, list]:
    """Points that pin a shape down, in the file's order, and face areas to tell shapes apart."""
    pts, areas = [], []
    for v in _each(shape, TopAbs_VERTEX):
        p = BRep_Tool.Pnt_s(TopoDS.Vertex(v))
        pts.append((p.X(), p.Y(), p.Z()))
    for e in _each(shape, TopAbs_EDGE):
        edge = TopoDS.Edge(e)
        if BRep_Tool.Degenerated_s(edge):
            continue
        c = BRepAdaptor_Curve(edge)
        a, b = c.FirstParameter(), c.LastParameter()
        p = c.Value(a + (b - a) * 0.37)  # off center: tells which way round it goes
        pts.append((p.X(), p.Y(), p.Z()))
    for f in _each(shape, TopAbs_FACE):
        g = GProp_GProps()
        BRepGProp.SurfaceProperties_s(f, g)
        c = g.CentreOfMass()
        pts.append((c.X(), c.Y(), c.Z()))
        areas.append(round(abs(g.Mass()), 1))
    return np.array(pts), areas


def fit(a: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, float]:
    """The turn and move that takes points a to b (4x4), and the worst miss."""
    ca, cb = a.mean(0), b.mean(0)
    u, _, vt = np.linalg.svd((a - ca).T @ (b - cb))
    flip = np.diag([1, 1, np.sign(np.linalg.det(vt.T @ u.T))])
    r = vt.T @ flip @ u.T
    m = np.eye(4)
    m[:3, :3], m[:3, 3] = r, cb - r @ ca
    return m, float(np.abs(a @ r.T + m[:3, 3] - b).max())


class Shared:
    def __init__(self):
        self.kinds: dict = {}  # what a cheap look says -> [(part, points)]
        self.known: dict = {}  # part key -> (part to use, 4x4 from its axes to this part's)

    def find(self, part) -> tuple:
        if part.key in self.known:
            return self.known[part.key]
        pts, areas = marks(part.shape)
        colors = tuple(part.face_colors.get(hash(f)) for f in _each(part.shape, TopAbs_FACE))
        look = (len(pts), tuple(areas), part.color, colors if any(colors) else None)
        same = self.kinds.setdefault(look, [])
        got = (part, np.eye(4))
        if len(pts):
            for other, theirs in same:
                m, miss = fit(theirs, pts)
                if miss < TOLERANCE:
                    got = (other, m)
                    break
            else:
                same.append((part, pts))
        self.known[part.key] = got
        return got
