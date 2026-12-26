"""Read a STEP file into a plain tree of named parts, with colors and placements.

Open CASCADE's "XCAF" document keeps the assembly tree, names, colors and placements that a
STEP file holds. `load` returns it as `Node` objects. The parsed document is cached as a .xbf
file in local/cad-cache/, because reading a big STEP file takes minutes and the cache seconds.
"""

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from OCP.BinXCAFDrivers import BinXCAFDrivers
from OCP.collections import Sequence_TDF_Label
from OCP.IFSelect import IFSelect_RetDone
from OCP.Message import Message_ProgressRange
from OCP.PCDM import PCDM_ReaderStatus, PCDM_StoreStatus
from OCP.Quantity import Quantity_Color, Quantity_ColorRGBA
from OCP.STEPCAFControl import STEPCAFControl_Reader
from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDF import TDF_Label, TDF_Tool
from OCP.TDocStd import TDocStd_Application, TDocStd_Document
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.XCAFDoc import XCAFDoc_ColorTool, XCAFDoc_ColorType, XCAFDoc_DocumentTool, XCAFDoc_ShapeTool

from paths import LOCAL

COLOR_TYPES = (XCAFDoc_ColorType.XCAFDoc_ColorSurf, XCAFDoc_ColorType.XCAFDoc_ColorGen)


@dataclass
class Part:
    """One shape in its own coordinates, in mm. Shared by every place it appears."""

    key: str
    name: str
    shape: object
    color: tuple | None  # linear RGBA
    face_colors: dict = field(default_factory=dict)  # face hash -> linear RGBA


@dataclass
class Node:
    name: str  # as in the CAD file
    path: str  # names from the top, joined with "/"
    local: np.ndarray  # 4x4, relative to the parent, mm
    part: Part | None = None
    color: tuple | None = None  # color given to this occurrence, over the part's own
    children: list = field(default_factory=list)

    def walk(self, world=None):
        world = self.local if world is None else world @ self.local
        yield self, world
        for c in self.children:
            yield from c.walk(world)


def matrix(loc) -> np.ndarray:
    t = loc.Transformation()
    m = np.eye(4)
    for r in range(3):
        for c in range(4):
            m[r, c] = t.Value(r + 1, c + 1)
    return m


def _entry(label) -> str:
    s = TCollection_AsciiString()
    TDF_Tool.Entry_s(label, s)
    return s.ToCString()


def _name(label) -> str:
    a = TDataStd_Name()
    if label.FindAttribute(TDataStd_Name.GetID_s(), a):
        return fix_text(a.Get().ToExtString())
    return ""


def fix_text(s: str) -> str:
    """Undo STEP escapes that some exporters leave in, and tidy spaces."""
    s = re.sub(r"\\X2\\([0-9A-F]+)\\X0\\",
               lambda m: bytes.fromhex(m[1]).decode("utf-16-be", "replace"), s)  # fmt: skip
    return re.sub(r"\s+", " ", s).strip()


def fingerprint(step: Path) -> str:
    st = step.stat()
    return hashlib.sha1(f"{step.name}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:10]


def _document(step: Path):
    app = TDocStd_Application()
    BinXCAFDrivers.DefineFormat_s(app)
    tag = fingerprint(step)
    cache = LOCAL / "cad-cache" / f"{re.sub(r'[^A-Za-z0-9.]+', '_', step.stem)}-{tag}.xbf"
    blank = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    if cache.exists():
        status = app.Open(TCollection_ExtendedString(str(cache)), blank)
        if status == PCDM_ReaderStatus.PCDM_RS_OK:
            return app, app.GetDocument(1)
        print(f"cache {cache.name}: {status}; reading the STEP file again")
    doc = app.NewDocument(TCollection_ExtendedString("BinXCAF"), blank)[0]
    r = STEPCAFControl_Reader()
    r.SetNameMode(True)
    r.SetColorMode(True)
    r.SetLayerMode(False)
    r.SetPropsMode(False)
    if r.ReadFile(str(step)) != IFSelect_RetDone:
        raise SystemExit(f"can't read {step}")
    if not r.Transfer(doc, Message_ProgressRange()):
        raise SystemExit(f"can't convert {step}")
    cache.parent.mkdir(parents=True, exist_ok=True)
    if app.SaveAs(doc, TCollection_ExtendedString(str(cache))) != PCDM_StoreStatus.PCDM_SS_OK:
        print(f"couldn't write {cache}")
    return app, doc


def _color(label) -> tuple | None:
    c = Quantity_ColorRGBA()
    for kind in COLOR_TYPES:
        if XCAFDoc_ColorTool.GetColor_s(label, kind, c):
            rgb: Quantity_Color = c.GetRGB()
            return (rgb.Red(), rgb.Green(), rgb.Blue(), c.Alpha())
    return None


def load(step: Path) -> Node:
    app, doc = _document(step)
    shapes = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    parts: dict[str, Part] = {}
    tag = fingerprint(step)

    def part_of(label) -> Part:
        key = _entry(label)
        if key in parts:
            return parts[key]
        shape = XCAFDoc_ShapeTool.GetShape_s(label)
        p = Part(f"{tag}#{key}", _name(label), shape, _color(label))
        # Colors given to solids or single faces. Faces win over the solid they're in.
        faces = {}
        for sub in _labels(XCAFDoc_ShapeTool.GetSubShapes_s, label):
            c = _color(sub)
            if c is None:
                continue
            s = XCAFDoc_ShapeTool.GetShape_s(sub)
            if s.ShapeType() == TopAbs_FACE:
                faces[hash(s)] = c
            else:
                fx = TopExp_Explorer(s, TopAbs_FACE)
                while fx.More():
                    p.face_colors[hash(fx.Current())] = c
                    fx.Next()
        p.face_colors.update(faces)
        parts[key] = p
        return p

    def build(label, path: str, color) -> Node:
        ref = label
        local = np.eye(4)
        name = _name(label)
        if XCAFDoc_ShapeTool.IsReference_s(label):
            ref = TDF_Label()
            XCAFDoc_ShapeTool.GetReferredShape_s(label, ref)
            local = matrix(XCAFDoc_ShapeTool.GetLocation_s(label))
            color = _color(label) or color
            # Instances are often called NAUO12 or =>[0:1:1:5]; the product name says more.
            product = _name(ref)
            if product and (not name or re.fullmatch(r"(NAUO|=>)?[\d\[\]:]*", name)):
                name = product
        name = name or _name(ref) or "unnamed"
        full = f"{path}/{name}" if path else name
        node = Node(name, full, local, color=color)
        kids = _components(ref)
        if kids:
            node.children = [build(k, full, color) for k in kids]
        else:
            node.part = part_of(ref)
        return node

    tops = [build(x, "", None) for x in _labels(shapes.GetFreeShapes)]
    root = tops[0] if len(tops) == 1 else Node(step.stem, step.stem, np.eye(4), children=tops)
    root._keep = (app, doc)  # the shapes live as long as the document
    return root


def _labels(get, *args) -> list:
    s = Sequence_TDF_Label()
    get(*args, s)
    return [s.Value(i) for i in range(1, s.Length() + 1)]


def _components(label) -> list:
    if not XCAFDoc_ShapeTool.IsAssembly_s(label):
        return []
    s = Sequence_TDF_Label()
    XCAFDoc_ShapeTool.GetComponents_s(label, s, False)
    return [s.Value(i) for i in range(1, s.Length() + 1)]


def find_step(source: str) -> Path:
    """The STEP file of a source in catalog/sources.toml."""
    folder = LOCAL / "cad" / source
    found = [p for p in sorted(folder.rglob("*")) if p.suffix.lower() in (".step", ".stp")]
    if len(found) != 1:
        raise SystemExit(f"{folder}: expected one STEP file, found {len(found)}. Run fetch.py")
    return found[0]
