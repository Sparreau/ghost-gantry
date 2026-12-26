"""Read a STEP file: every solid with its name, size, volume, holes and a triangle mesh.

    uv run python cad.py <file.step> [--holes] [--match text]

Units are millimeters, in the file's own coordinates (assembly placements applied).
"""

import argparse
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from OCP.Bnd import Bnd_Box
from OCP.BRep import BRep_Tool
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.collections import Sequence_TDF_Label
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.GProp import GProp_GProps
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_Label
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED, TopAbs_SOLID
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape
from OCP.XCAFDoc import XCAFDoc_DocumentTool, XCAFDoc_ShapeTool


@dataclass
class Hole:
    """One round hole: a concave cylinder that goes all the way round."""

    center: tuple[float, float, float]  # the middle of its axis
    axis: tuple[float, float, float]
    diameter: float
    depth: float


@dataclass
class Solid:
    name: str
    shape: TopoDS_Shape = field(repr=False)

    def bounds(self) -> tuple[np.ndarray, np.ndarray]:
        """From the mesh: exact on flat faces, up to 0.05 mm small on curved ones, and fast."""
        BRepMesh_IncrementalMesh(self.shape, 0.05, False, 0.3, True)
        box = Bnd_Box()
        BRepBndLib.Add_s(self.shape, box, True)
        box.SetGap(0.0)
        a, b = box.CornerMin(), box.CornerMax()
        return np.array([a.X(), a.Y(), a.Z()]), np.array([b.X(), b.Y(), b.Z()])

    def volume_mm3(self) -> float:
        props = GProp_GProps()
        BRepGProp.VolumeProperties_s(self.shape, props)
        return abs(props.Mass())

    def centroid(self) -> np.ndarray:
        props = GProp_GProps()
        BRepGProp.VolumeProperties_s(self.shape, props)
        c = props.CentreOfMass()
        return np.array([c.X(), c.Y(), c.Z()])

    def holes(self, smallest: float = 1.4, largest: float = 60.0) -> list[Hole]:
        return find_holes(self.shape, smallest, largest)

    def mesh(self, deviation: float = 0.02, angle: float = 0.2) -> tuple[np.ndarray, np.ndarray]:
        return triangles(self.shape, deviation, angle)


def _name(label: TDF_Label) -> str:
    attr = TDataStd_Name()
    if label.FindAttribute(TDataStd_Name.GetID_s(), attr):
        return attr.Get().ToExtString()
    return ""


def _solids(label: TDF_Label, place: TopLoc_Location, trail: tuple[str, ...], out: list[Solid]) -> None:
    here = place.Multiplied(XCAFDoc_ShapeTool.GetLocation_s(label))
    name = _name(label)
    target = label
    if XCAFDoc_ShapeTool.IsReference_s(label):
        target = TDF_Label()
        XCAFDoc_ShapeTool.GetReferredShape_s(label, target)
        name = _name(target) or name
    trail = (*trail, name) if name and (not trail or trail[-1] != name) else trail
    if XCAFDoc_ShapeTool.IsAssembly_s(target):
        parts = Sequence_TDF_Label()
        XCAFDoc_ShapeTool.GetComponents_s(target, parts)
        for i in range(1, parts.Length() + 1):
            _solids(parts.Value(i), here, trail, out)
        return
    shape = XCAFDoc_ShapeTool.GetShape_s(target).Moved(here)
    walk = TopExp_Explorer(shape, TopAbs_SOLID)
    while walk.More():
        out.append(Solid("/".join(trail), walk.Current()))
        walk.Next()


def read_step(path: Path | str) -> list[Solid]:
    doc = TDocStd_Document(TCollection_ExtendedString("dw"))
    reader = STEPCAFControl_Reader()
    reader.SetNameMode(True)
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError(f"can't read {path}")
    if not reader.Transfer(doc):
        raise ValueError(f"nothing to import in {path}")
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    roots = Sequence_TDF_Label()
    tool.GetFreeShapes(roots)
    out: list[Solid] = []
    for i in range(1, roots.Length() + 1):
        _solids(roots.Value(i), TopLoc_Location(), (), out)
    for solid in out:
        solid._doc = doc  # keeps the document alive as long as its shapes
    return out


def find_holes(shape: TopoDS_Shape, smallest: float, largest: float) -> list[Hole]:
    """Concave cylinder faces, joined when they share an axis and radius, that close a full turn."""
    faces = []
    walk = TopExp_Explorer(shape, TopAbs_FACE)
    while walk.More():
        face = TopoDS.Face(walk.Current())
        walk.Next()
        surface = BRepAdaptor_Surface(face, True)
        if surface.GetType() != GeomAbs_Cylinder:
            continue
        cylinder = surface.Cylinder()
        diameter = 2 * cylinder.Radius()
        # A hole's face points toward its axis. A cylinder's own normal points outward, unless
        # its coordinate system is left-handed.
        outward = cylinder.Direct() != (face.Orientation() == TopAbs_REVERSED)
        if outward or not smallest <= diameter <= largest:
            continue
        axis = cylinder.Axis()
        d = np.array([axis.Direction().X(), axis.Direction().Y(), axis.Direction().Z()])
        d = d if tuple(np.round(d, 6)) > (0, 0, 0) else -d
        p = np.array([axis.Location().X(), axis.Location().Y(), axis.Location().Z()])
        turn = abs(surface.LastUParameter() - surface.FirstUParameter())
        flip = 1 if np.dot(d, [axis.Direction().X(), axis.Direction().Y(), axis.Direction().Z()]) > 0 else -1
        base = float(np.dot(p, d))
        ends = sorted(base + flip * v for v in (surface.FirstVParameter(), surface.LastVParameter()))
        foot = p - np.dot(p, d) * d
        faces.append((diameter, d, foot, turn, ends))
    holes, used = [], [False] * len(faces)
    for i, (dia, d, foot, turn, ends) in enumerate(faces):
        if used[i]:
            continue
        lo, hi, total = ends[0], ends[1], turn * (ends[1] - ends[0])
        used[i] = True
        changed = True
        while changed:
            changed = False
            for j, (dia2, d2, foot2, turn2, ends2) in enumerate(faces):
                if used[j] or abs(dia - dia2) > 1e-3 or np.linalg.norm(foot - foot2) > 1e-3:
                    continue
                if abs(abs(np.dot(d, d2)) - 1) > 1e-6 or ends2[0] > hi + 0.01 or ends2[1] < lo - 0.01:
                    continue
                used[j], changed = True, True
                lo, hi = min(lo, ends2[0]), max(hi, ends2[1])
                total += turn2 * (ends2[1] - ends2[0])
        # At least three quarters of the full wall: fillets and slot ends don't count.
        if hi - lo > 0.3 and total >= 0.75 * 2 * math.pi * (hi - lo):
            c = foot + d * (lo + hi) / 2
            holes.append(Hole(tuple(map(float, c)), tuple(map(float, d)), dia, hi - lo))
    return holes


def triangles(shape: TopoDS_Shape, deviation: float, angle: float) -> tuple[np.ndarray, np.ndarray]:
    """Vertices and faces. No point of the mesh is further than `deviation` from the CAD surface."""
    BRepMesh_IncrementalMesh(shape, deviation, False, angle, True)
    points, faces, offset = [], [], 0
    walk = TopExp_Explorer(shape, TopAbs_FACE)
    while walk.More():
        face = TopoDS.Face(walk.Current())
        walk.Next()
        place = TopLoc_Location()
        poly = BRep_Tool.Triangulation_s(face, place)
        if poly is None:
            continue
        move = place.Transformation()
        for i in range(1, poly.NbNodes() + 1):
            p = poly.Node(i).Transformed(move)
            points.append((p.X(), p.Y(), p.Z()))
        flipped = face.Orientation() == TopAbs_REVERSED
        for i in range(1, poly.NbTriangles() + 1):
            a, b, c = poly.Triangle(i).Get()
            faces.append((a, c, b) if flipped else (a, b, c))
            faces[-1] = tuple(offset + k - 1 for k in faces[-1])
        offset += poly.NbNodes()
    return np.array(points, float).reshape(-1, 3), np.array(faces, int).reshape(-1, 3)


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")  # some CAD names aren't in Windows' code page
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("files", nargs="+")
    ap.add_argument("--holes", action="store_true")
    ap.add_argument("--match", default="", help="only solids whose name contains this")
    ap.add_argument("--min", type=float, default=1.4)
    ap.add_argument("--max", type=float, default=12.0)
    args = ap.parse_args()
    for path in args.files:
        print(f"== {Path(path).name}")
        for s in read_step(path):
            if args.match.lower() not in s.name.lower():
                continue
            lo, hi = s.bounds()
            print(
                f"{s.name[-90:]:<60} x {lo[0]:8.2f} {hi[0]:8.2f}  y {lo[1]:8.2f} {hi[1]:8.2f}"
                f"  z {lo[2]:8.2f} {hi[2]:8.2f}  {s.volume_mm3() / 1000:8.2f} cm3"
            )
            if args.holes:
                for h in sorted(s.holes(args.min, args.max), key=lambda h: (h.diameter, h.center)):
                    c, a = h.center, h.axis
                    print(
                        f"    d {h.diameter:5.2f} depth {h.depth:6.2f}  at {c[0]:8.2f} {c[1]:8.2f} {c[2]:8.2f}"
                        f"  axis {a[0]:5.2f} {a[1]:5.2f} {a[2]:5.2f}"
                    )


if __name__ == "__main__":
    main()
