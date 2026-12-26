"""Turn CAD shapes into triangles, with normals taken from the exact surfaces.

Each CAD face is meshed with its own points, so an edge between two flat faces stays sharp,
while faces that run smoothly into each other get the same normal on both sides and shade as
one surface. Points that match in place, normal and color are then joined.

Open CASCADE's mesher drops some cones, mostly the chamfers around screw holes, or covers them
twice. Every face's triangles are compared with its exact area, and faces that fail are meshed
again here from their neighbors' edge points, so the part stays closed.
"""

import math

from dataclasses import dataclass

import numpy as np
from manifold3d import triangulate
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepGProp import BRepGProp
from OCP.BRepLib import BRepLib_ToolTriangulatedShape
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.BRepTools import BRepTools, BRepTools_WireExplorer
from OCP.GeomAbs import GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane
from OCP.gp import gp_Pnt, gp_Vec
from OCP.GProp import GProp_GProps
from OCP.IMeshTools import IMeshTools_Parameters
from OCP.OSD import OSD_ThreadPool
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_WIRE
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS

from lean import Lean

OSD_ThreadPool.DefaultPool_s(6)  # this PC is shared: at most 6 jobs


@dataclass(frozen=True)
class Quality:
    """How closely triangles follow the CAD surface."""

    distance: float  # largest gap between a flat triangle and the real surface, mm
    angle: float  # largest turn between neighboring triangles, radians
    smallest: float  # don't add points closer together than this, mm


# lod0 fills a 1440p screen with one part; lod1 is for the whole toolhead. Levels 2 and 3 are made
# from level 1 by lean.py: 2 is for the whole printer in view, 3 for shadows and from further away.
# The third entry here is for the few parts lean.py can't do.
QUALITY = {
    "close": [Quality(0.01, 0.13, 0.05), Quality(0.04, 0.35, 0.2), Quality(0.2, 0.8, 1.0)],
    "board": [Quality(0.03, 0.35, 0.1), Quality(0.1, 0.8, 0.5), Quality(0.4, 1.2, 1.5)],
    "normal": [Quality(0.02, 0.2, 0.1), Quality(0.08, 0.45, 0.4), Quality(0.4, 0.9, 1.5)],
}
LEAN = [None, Lean(0.02, 0.02), Lean(0.25, 0.4, 10), Lean(0.8, 0.8, 6, inside=True)]


@dataclass
class Mesh:
    pos: np.ndarray
    nrm: np.ndarray
    tri: np.ndarray
    color: tuple | None  # linear RGBA, or None for the part's own color


def mesh_shape(shape, face_colors: dict, q: Quality) -> list[Mesh]:
    """One Mesh per color found on the faces. Coordinates are the part's own, in mm."""
    BRepTools.Clean_s(shape, True)
    p = IMeshTools_Parameters()
    p.Deflection, p.Angle, p.MinSize = q.distance, q.angle, q.smallest
    p.DeflectionInterior, p.AngleInterior = q.distance, max(q.angle, 0.2)
    p.InParallel, p.Relative = True, False
    BRepMesh_IncrementalMesh(shape, p)
    faces = []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        faces.append(TopoDS.Face(ex.Current()))
        ex.Next()
    groups: dict = {}
    neighbors = None
    # A flat triangle covers a little less than a curved face: allow for that.
    loose = 0.03 + 1 - math.sin(q.angle / 2) / (q.angle / 2)
    for face in faces:
        got = _read(face)
        exact = _exact_area(face)
        if exact > 0.01 and (got is None or abs(_area(got) - exact) > loose * exact + 0.01):
            neighbors = neighbors or _edge_faces(faces)
            again = _patch(face, neighbors, q)
            if again and (got is None or abs(_area(again) - exact) < abs(_area(got) - exact)):
                got = again
        if got and exact <= 0.01 and _area(got) > 2 * exact + 0.01:
            got = None  # triangles across a face that has no real area
        if got is None:
            if exact > 0.05:
                FAILED.append((round(exact, 2), hash(face)))
            continue
        pos, nrm, tri = got
        if face.Orientation() == TopAbs_REVERSED:
            tri, nrm = tri[:, ::-1], -nrm
        pos, nrm, tri = _repair(pos, nrm, tri)
        if len(tri):
            groups.setdefault(face_colors.get(hash(face)), []).append((pos, nrm, tri))
    BRepTools.Clean_s(shape, True)
    return [_join(g, color) for color, g in groups.items()]


FAILED: list = []  # (area in mm2, face) of faces with no triangles at all, for the caller


def _read(face):
    """Points, normals and triangles Open CASCADE made for a face, before its orientation."""
    loc = TopLoc_Location()
    t = BRep_Tool.Triangulation_s(face, loc)
    if t is None or t.NbTriangles() == 0:
        return None
    BRepLib_ToolTriangulatedShape.ComputeNormals_s(face, t)
    n = t.NbNodes()
    pos, nrm = np.empty((n, 3)), np.empty((n, 3))
    for i in range(n):
        a, v = t.Node(i + 1), t.Normal(i + 1)
        pos[i] = a.X(), a.Y(), a.Z()
        nrm[i] = v.X(), v.Y(), v.Z()
    tri = np.array([t.Triangle(i + 1).Get() for i in range(t.NbTriangles())], np.int64) - 1
    m = _matrix(loc)
    return pos @ m[:, :3].T + m[:, 3], nrm @ m[:, :3].T, tri


def _matrix(loc) -> np.ndarray:
    t = loc.Transformation()
    return np.array([[t.Value(r, c) for c in range(1, 5)] for r in range(1, 4)])


def _area(mesh) -> float:
    pos, _, tri = mesh
    a = pos[tri]
    return float(np.linalg.norm(np.cross(a[:, 1] - a[:, 0], a[:, 2] - a[:, 0]), axis=1).sum() / 2)


def _exact_area(face) -> float:
    g = GProp_GProps()
    BRepGProp.SurfaceProperties_s(face, g)
    return abs(g.Mass())


def _edge_faces(faces) -> dict:
    """Which faces share each edge."""
    out: dict = {}
    for f in faces:
        ex = TopExp_Explorer(f, TopAbs_EDGE)
        while ex.More():
            out.setdefault(hash(ex.Current()), []).append(f)
            ex.Next()
    return out


def _edge_points(edge, face, neighbors: dict, q: Quality) -> list[tuple[float, np.ndarray | None]]:
    """Parameters along an edge, with the exact points a neighboring face's mesh used there."""
    for other in neighbors.get(hash(edge), []):
        if other.IsSame(face):
            continue
        loc = TopLoc_Location()
        t = BRep_Tool.Triangulation_s(other, loc)
        if t is None:
            continue
        p = BRep_Tool.PolygonOnTriangulation_s(edge, t, loc)
        if p is None or not p.HasParameters():
            continue
        m = _matrix(loc)
        out = []
        for i in range(1, p.NbNodes() + 1):
            a = t.Node(p.Node(i))
            out.append((p.Parameter(i), m[:, :3] @ (a.X(), a.Y(), a.Z()) + m[:, 3]))
        return out
    first, last = BRep_Tool.Range_s(edge)
    straight = BRep_Tool.IsClosed_s(edge, face)  # the seam of a cone or cylinder
    n = 1 if straight else max(2, math.ceil(abs(last - first) / q.angle))
    return [(first + (last - first) * i / n, None) for i in range(n + 1)]


def _patch(face, neighbors: dict, q: Quality):
    """Mesh a cone, cylinder or plane from its outline alone; None if that doesn't work."""
    s = BRepAdaptor_Surface(face, True)
    if s.GetType() not in (GeomAbs_Cone, GeomAbs_Cylinder, GeomAbs_Plane):
        return None
    forward = TopoDS.Face(face.Oriented(TopAbs_FORWARD))
    loops, pos, nrm = [], [], []
    across, up = 1e-6, 1e-6  # mm per unit of the surface's own u and v
    p, du, dv = gp_Pnt(), gp_Vec(), gp_Vec()
    wires = TopExp_Explorer(forward, TopAbs_WIRE)
    while wires.More():
        loop = []
        ex = BRepTools_WireExplorer(TopoDS.Wire(wires.Current()), forward)
        while ex.More():
            edge = ex.Current()
            curve = BRep_Tool.CurveOnSurface_s(edge, forward, 0.0, 0.0)
            if curve is None:
                return None
            line = _edge_points(edge, face, neighbors, q)
            if edge.Orientation() == TopAbs_REVERSED:
                line = line[::-1]
            for t, at in line[:-1]:  # the last point is the next edge's first
                uv = curve.Value(t)
                s.D1(uv.X(), uv.Y(), p, du, dv)
                n = np.cross((du.X(), du.Y(), du.Z()), (dv.X(), dv.Y(), dv.Z()))
                size = np.linalg.norm(n)
                nrm.append(n / size if size > 1e-12 else np.zeros(3))
                pos.append(np.array((p.X(), p.Y(), p.Z())) if at is None else at)
                across, up = max(across, du.Magnitude()), max(up, dv.Magnitude())
                loop.append((uv.X(), uv.Y()))
            ex.Next()
        if len(loop) > 2:
            loops.append(np.array(loop))
        wires.Next()
    if not loops:
        return None
    # Flatten the surface at about its true size, so the triangles come out well shaped.
    flat = [loop * (across, up) for loop in loops]
    try:
        tri = np.array(triangulate(flat, allow_convex=False), np.int64).reshape(-1, 3)
    except (ValueError, RuntimeError):
        return None
    if not len(tri):
        return None
    return np.array(pos), np.array(nrm), tri


def _repair(pos, nrm, tri):
    """Replace normals that are missing or face the wrong way.

    Slivers with no area stay: they can't be seen, and without them the part isn't closed."""
    e1, e2 = pos[tri[:, 1]] - pos[tri[:, 0]], pos[tri[:, 2]] - pos[tri[:, 0]]
    flat = np.cross(e1, e2)
    total = np.zeros_like(pos)
    for k in range(3):
        np.add.at(total, tri[:, k], flat)
    size = np.linalg.norm(total, axis=1, keepdims=True)
    mean = np.divide(total, size, out=np.zeros_like(total), where=size > 0)
    length = np.linalg.norm(nrm, axis=1, keepdims=True)
    good = (length[:, 0] > 0.5) & np.isfinite(nrm).all(1)
    # A CAD normal more than about 100 degrees from its own triangles is a bad surface.
    good &= (nrm * mean).sum(1) > -0.2 * length[:, 0]
    nrm = np.where(good[:, None], nrm / np.maximum(length, 1e-12), mean)
    return pos, nrm, tri


def _join(faces, color) -> Mesh:
    pos = np.concatenate([f[0] for f in faces])
    nrm = np.concatenate([f[1] for f in faces])
    start = np.cumsum([0] + [len(f[0]) for f in faces[:-1]])
    tri = np.concatenate([f[2] + s for f, s in zip(faces, start)])
    key = np.concatenate([np.round(pos * 1e4), np.round(nrm * 500)], axis=1).astype(np.int64)
    _, first, back = np.unique(key, axis=0, return_index=True, return_inverse=True)
    tri = back.reshape(-1)[tri]
    tri = tri[(tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])]
    pos, nrm = pos[first], nrm[first]
    # Order points by first use: draws faster and compresses better.
    used, order = np.unique(tri.reshape(-1), return_index=True)
    rank = np.empty(len(pos), np.int64)
    used = used[np.argsort(order)]
    rank[used] = np.arange(len(used))
    return Mesh(pos[used], nrm[used], rank[tri], color)
