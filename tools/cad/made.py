"""Plain models of bought parts that have no published CAD here, drawn from their catalog sizes.

An assembly takes one with `source = "made"` and `file = "<name>"`. They look right and take up the
right room; don't measure anything from them. Each is drawn in its own axes, in mm:

    blower-4010     40 x 40 x 10 mm blower, back at Z 0, inlet toward +Z, outlet toward -Y. The
                    impeller sits 4.06 mm to +X, and turns counterclockwise seen from +Z.
    bambu-hotend    A Bambu Lab style hotend, nozzle tip at the origin, 47.4 mm to its seat.
    dragon-hotend   Phaetus Dragon, Phaetus Rapido and E3D V6 style hotends, nozzle tip at the origin. Drawn to
    rapido-hotend   the pockets in Voron's printheads: widths, heights and screw places are the pocket's, and
    v6-hotend       everything under the heat sink is a guess.
    M3 standoff 20  A hexagon standoff, 5.5 mm wide, from Z 0 up.
    plate WxDxH     A block, centered on X and Y, from Z 0 up.
    M3x50 BHCS      A button head screw: head's underside at Z 0, shank toward -Z. Also SHCS, and M2, M2.5.
    M3 square nut   Centered, axis along Z.
"""

import math
import re

import numpy as np
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon, BRepBuilderAPI_Transform
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCone, BRepPrimAPI_MakeCylinder
from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism, BRepPrimAPI_MakeSphere
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from xcaf import Node, Part

Z = gp_Dir(0, 0, 1)
SCREWS = {  # shank, then head width, head height and key size for button and socket heads
    "M2": (2.0, (3.8, 1.1, 1.3), (3.8, 2.0, 1.5)),
    "M2.5": (2.5, (4.7, 1.5, 1.5), (4.5, 2.5, 2.0)),
    "M3": (3.0, (5.7, 1.65, 2.0), (5.5, 3.0, 2.5)),
}


def box(x, y, z):
    """A block between two values on each axis."""
    return BRepPrimAPI_MakeBox(gp_Pnt(x[0], y[0], z[0]), gp_Pnt(x[1], y[1], z[1])).Shape()


def disk(r, z, at=(0.0, 0.0)):
    return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(*at, z[0]), Z), r, z[1] - z[0]).Shape()


def cone(r0, r1, z, at=(0.0, 0.0)):
    return BRepPrimAPI_MakeCone(gp_Ax2(gp_Pnt(*at, z[0]), Z), r0, r1, z[1] - z[0]).Shape()


def across(r, x, y, z):
    """A round bar or hole along X."""
    return BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(x[0], y, z), gp_Dir(1, 0, 0)), r, x[1] - x[0]).Shape()


def prism(corners, z):
    outline = BRepBuilderAPI_MakePolygon()
    for x, y in corners:
        outline.Add(gp_Pnt(x, y, z[0]))
    outline.Close()
    return BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(outline.Wire()).Face(), gp_Vec(0, 0, z[1] - z[0])).Shape()


def hexagon(wide, z):
    r = wide / math.sqrt(3)
    return prism([(r * math.cos(a), r * math.sin(a)) for a in np.arange(6) * math.pi / 3], z)


def turned(shape, angle, at=(0.0, 0.0)):
    t = gp_Trsf()
    t.SetRotation(gp_Ax1(gp_Pnt(*at, 0), Z), angle)
    return BRepBuilderAPI_Transform(shape, t, True).Shape()


def join(first, *rest):
    for s in rest:
        first = BRepAlgoAPI_Fuse(first, s).Shape()
    return first


def cut(first, *rest):
    for s in rest:
        first = BRepAlgoAPI_Cut(first, s).Shape()
    return first


def blower_4010() -> dict:
    half, hub = 19.9, (4.06, 0.0)
    room = (0.9, 9.0)  # inside height
    scroll = join(disk(15.0, room, hub), disk(17.0, room, (2.0, 0)), disk(18.0, room, (0.9, 0)),
                  box((-17.1, 7.0), (-half, 0), room))  # fmt: skip
    case = cut(box((-half, half), (-half, half), (0.05, 9.95)), scroll, disk(12.6, (8, 11), hub))
    corners = [(x, y) for x in (-half, half) for y in (-half, half)]
    for x, y in corners:  # rounded corners, and the two ears' screw holes
        sx, sy = math.copysign(1, x), math.copysign(1, y)
        spare = box(sorted((x, x - 3 * sx)), sorted((y, y - 3 * sy)), (-1, 11))
        case = cut(case, cut(spare, disk(3.0, (-1, 11), (x - 3 * sx, y - 3 * sy))))
    case = cut(case, *(disk(1.6, (-1, 11), (s * 17.0, s * 17.0)) for s in (-1, 1)))
    wheel = join(disk(9.0, (1.2, 8.6), hub), disk(14.2, (1.2, 1.9), hub))
    wheel = join(wheel, cut(disk(14.2, (7.6, 8.4), hub), disk(13.2, (7, 9), hub)))
    blade = box((11.0, 14.3), (-0.3, 0.3), (1.9, 8.0))
    blade = turned(blade, math.radians(-38), (12.6, 0))
    t = gp_Trsf()
    t.SetTranslation(gp_Vec(*hub, 0))
    blade = BRepAlgoAPI_Common(BRepBuilderAPI_Transform(blade, t, True).Shape(), disk(14.2, (0, 9), hub)).Shape()
    wheel = join(wheel, *(turned(blade, 2 * math.pi * k / 25, hub) for k in range(25)))
    return {"4010 blower housing": case, "4010 blower impeller": wheel}


def bambu_hotend() -> dict:
    fins = [box((-8.0, 8.0), (-6.9, 6.9), (z, z + 1.1)) for z in np.arange(20.0, 40.5, 2.6)]
    sink = join(box((-3.6, 3.6), (-5.0, 5.0), (20.0, 41.1)), *fins, box((-3.8, 3.8), (-5.9, 5.9), (39.0, 47.4)))
    sink = cut(sink, disk(1.0, (19, 48)), *(across(1.25, (-5, 5), y, 44.22) for y in (-3.425, 3.425)))
    neck = cut(disk(1.6, (13.0, 20.0)), disk(1.0, (12, 21)))
    heater = cut(box((-5.5, 5.5), (-6.5, 6.5), (5.0, 13.5)), disk(1.0, (4, 14)))
    nozzle = cut(join(cone(0.5, 3.0, (0.0, 3.6)), disk(3.0, (3.6, 5.0))), disk(0.2, (-1, 2)), disk(1.0, (2, 6)))
    return {"Heat sink": sink, "Heat break": neck, "Heater": heater, "Nozzle": nozzle}


def v6_nozzle() -> dict:
    """The usual nozzle and 23 x 16 x 11.5 mm block with its heater across the back."""
    block = cut(box((-8.0, 15.0), (-8.0, 8.0), (5.0, 16.5)), across(3.0, (-9, 16), 5.0, 9.5), disk(3.0, (4, 17)))
    nozzle = join(cone(0.5, 2.5, (0.0, 2.0)), hexagon(7.0, (2.0, 5.0)), disk(2.9, (5.0, 12.0)))
    heater = across(2.9, (-10.0, 14.0), 5.0, 9.5)
    return {"Heater": block, "Heater cartridge": heater, "Nozzle": cut(nozzle, disk(0.2, (-1, 3)), disk(1.0, (2, 13)))}


def finned(wide: float, core: float, z, pitch: float, fin: float) -> object:
    """A round heat sink with fins from one height to another."""
    fins = [disk(wide, (h, min(h + fin, z[1]))) for h in np.arange(z[0], z[1] - 0.2, pitch)]
    return join(disk(core, z), *fins)


def v6_hotend() -> dict:
    sink = join(finned(11.15, 6.5, (20.0, 46.0), 2.5, 1.0), disk(8.0, (49.7, 52.7)), disk(5.9, (46.0, 61.5)),
                disk(8.0, (58.7, 61.4)))  # fmt: skip
    return {"Heat sink": cut(sink, disk(2.0, (19, 62))), "Heat break": disk(1.5, (12.0, 20.0)), **v6_nozzle()}


def dragon_hotend() -> dict:
    around = [(s * 5.66, t * 5.66) for s in (-1, 1) for t in (-1, 1)]
    sink = join(finned(11.0, 7.0, (22.0, 45.0), 2.6, 1.3), disk(11.0, (45.0, 49.5)))
    sink = cut(sink, disk(2.0, (21, 50)), *(disk(1.05, (44, 50), at) for at in around))
    legs = join(*(disk(0.9, (16.5, 22.0), at) for at in around), disk(1.5, (12.0, 22.0)))
    return {"Heat sink": sink, "Heat break": legs, **v6_nozzle()}


def rapido_hotend() -> dict:
    around = [(4.36, 6.71), (-6.71, 4.36), (-4.36, -6.71), (6.71, -4.36)]
    sink = join(finned(11.0, 7.5, (27.0, 46.0), 2.4, 1.2), disk(10.0, (46.0, 54.0)))
    sink = cut(sink, disk(2.0, (26, 55)), *(disk(1.05, (48, 55), at) for at in around))
    legs = join(*(disk(0.9, (21.0, 27.0), at) for at in around), disk(1.5, (12.0, 27.0)))
    heater = cut(join(disk(9.0, (6.0, 21.0)), cone(6.0, 9.0, (4.6, 6.0))), disk(3.0, (4, 13)))
    return {"Heat sink": sink, "Heat break": legs, "Heater": heater, "Nozzle": v6_nozzle()["Nozzle"]}


def screw(size: str, length: float, head: str) -> dict:
    d, *heads = SCREWS[size]
    wide, high, key = heads[head == "SHCS"]
    if head == "SHCS":
        top = disk(wide / 2, (0, high))
    else:  # a slice of a ball, flat on top
        top = 0.55 * wide / 2
        r = (((wide / 2) ** 2 - top**2 - high**2) / (2 * high)) if high else 0
        ball = math.hypot(wide / 2, r)
        top = BRepAlgoAPI_Common(BRepPrimAPI_MakeSphere(gp_Pnt(0, 0, -r), ball).Shape(), disk(wide / 2, (0, high))).Shape()
    top = cut(top, hexagon(key, (0.45 * high, high + 1)))
    return {f"{size}x{length:g} {head}": join(top, disk(d / 2, (-length, 0)))}


HOTENDS = {"dragon-hotend": dragon_hotend, "rapido-hotend": rapido_hotend, "v6-hotend": v6_hotend}


def build(name: str) -> Node:
    """The named stand-in as a tree of nodes, like xcaf.load gives for a STEP file."""
    if name == "blower-4010":
        parts = blower_4010()
    elif name == "bambu-hotend":
        parts = bambu_hotend()
    elif name in HOTENDS:
        parts = HOTENDS[name]()
    elif m := re.fullmatch(r"M3 standoff ([\d.]+)", name):
        parts = {name: cut(hexagon(5.5, (0, float(m[1]))), disk(1.25, (-1, float(m[1]) + 1)))}
    elif name == "M3 square nut":
        parts = {name: cut(box((-2.75, 2.75), (-2.75, 2.75), (-0.9, 0.9)), disk(1.25, (-2, 2)))}
    elif m := re.fullmatch(r"plate ([\d.]+)x([\d.]+)x([\d.]+)", name):
        w, d, h = map(float, m.groups())
        parts = {name: box((-w / 2, w / 2), (-d / 2, d / 2), (0, h))}
    elif m := re.fullmatch(r"(M[\d.]+)x([\d.]+) (BHCS|SHCS)", name):
        parts = screw(m[1], float(m[2]), m[3])
    else:
        raise SystemExit(f"made.py can't draw {name!r}")
    top = Node(name, name, np.eye(4))
    for k, shape in parts.items():
        top.children.append(Node(k, f"{name}/{k}", np.eye(4), Part(f"made:{name}:{k}", k, shape, None)))
    return top
