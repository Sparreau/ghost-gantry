"""Turn published STEP files into glTF: every part named, in place, with detail levels.

    uv run --project tools/cad python -I tools/cad/step2glb.py <source id> [-o out.glb]
    uv run --project tools/cad python -I tools/cad/step2glb.py --assembly catalog/toolhead-galileo2/assembly.toml
    uv run --project tools/cad python -I tools/cad/step2glb.py --assembly catalog/voron24-330/frame.toml

The first form converts one file from catalog/sources.toml as it is. The second puts parts from
several files together; see `read_assembly` for the format.

Output, as docs/architecture.md asks: meters, Y up. CAD axes are X right, Y back, Z up, so
CAD (x, y, z) becomes glTF (x, z, -y) / 1000. Each part is a node with its CAD name; `extras`
holds cad_path, bbox_mm (in the assembly's CAD axes), source, license, finish. Its meshes are on
child nodes named <part>__lod0 to __lod3; a part without __lod3 has nothing to gain from it. Every
level has the same primitives in the same order. Repeated parts share meshes, also when the CAD file
repeats a shape in other coordinates (shapes.py).
"""

import argparse
import fnmatch
import re
import sys
import time
import tomllib
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import chains  # noqa: E402
import finishes as fin  # noqa: E402
import made  # noqa: E402
from geometry import bbox  # noqa: E402
from glb import Glb  # noqa: E402
from lean import Solid, lean  # noqa: E402
from mesh import LEAN, QUALITY, Mesh, Quality, mesh_shape  # noqa: E402
from OCP.BRep import BRep_Builder  # noqa: E402
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut  # noqa: E402
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform  # noqa: E402
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder  # noqa: E402
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf  # noqa: E402
from OCP.TopAbs import TopAbs_SOLID  # noqa: E402
from OCP.TopExp import TopExp_Explorer  # noqa: E402
from OCP.TopoDS import TopoDS_Compound  # noqa: E402
from paths import LOCAL  # noqa: E402
from paths import sources as published  # noqa: E402
from resize import Resize, Warp, rail_screws  # noqa: E402
from shapes import Shared  # noqa: E402
from xcaf import Node, Part, find_step, load  # noqa: E402

# CAD axes to glTF axes: x, z, -y.
AXES = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], float)
MM = 0.001


def to_gltf(m: np.ndarray) -> np.ndarray:
    out = np.eye(4)
    out[:3, :3] = AXES @ m[:3, :3] @ AXES.T
    out[:3, 3] = AXES @ m[:3, 3] * MM
    return out


@dataclass
class Item:
    """One part to write: where it is, what it's made of, and where it came from."""

    node: Node
    world: np.ndarray  # in the assembly's CAD axes, mm
    group: str
    source: str
    license: str
    finish: str
    name: str = ""
    extras: dict = field(default_factory=dict)
    merged: list = field(default_factory=list)  # (node, matrix within this item) if joined
    warp: Warp | None = None  # stretches the part, in the assembly's axes

    def box(self) -> tuple[np.ndarray, np.ndarray]:
        lo, hi = bbox(self.node, self.world)
        return (self.warp(lo), self.warp(hi)) if self.warp else (lo, hi)


class Writer:
    def __init__(self, name: str, quality: str, note: dict, origin=(0, 0, 0)):
        self.glb = Glb("ghost-gantry step2glb", note)
        self.name, self.levels = name, QUALITY[quality]
        self.root = self.glb.node(name)
        self.groups: dict[str, int] = {}
        self.origin = np.array(origin, float)  # the model's origin, in the assembly's axes
        self.cache: dict = {}
        self.stretched: dict = {}
        self.shared = Shared()
        self.stats: list[dict] = []

    def group(self, path: str) -> int:
        """Node for a group such as "tap_moving/stealthburner", made on first use."""
        if not path:
            return self.root
        if path not in self.groups:
            parent, _, name = path.rpartition("/")
            self.groups[path] = self.glb.node(name, self.group(parent), extras={"group": path})
        return self.groups[path]

    def material(self, finish: str, color) -> int:
        what, default, metal, rough = fin.FINISHES[finish]
        if finish in fin.KEEPS_CAD_COLOR and color is not None:
            kind = "metal" if finish == "metal" else "cad"
            return self.glb.material(f"{kind}_{fin.srgb_hex(color)}", color, metal, rough)
        return self.glb.material(finish, fin.linear(default), metal, rough, extras={"finish": what})

    def meshes(self, item: Item) -> tuple[list[tuple[int, int]], np.ndarray]:
        """(mesh index, triangles) for each detail level, made once per shape and finish, and
        where the mesh goes in the assembly's axes."""
        place = item.world
        if item.merged or item.warp:
            parts = [(n, n.part, m) for n, m in item.merged or [(item.node, np.eye(4))]]
        else:
            part, turn = self.shared.find(item.node.part)
            parts, place = [(item.node, part, np.eye(4))], item.world @ turn
        key = (tuple((p.key, n.color, m.tobytes()) for n, p, m in parts), item.finish)
        if item.warp:
            place = item.world.copy()
            place[:3, 3] += item.warp.shift(item.box()[0])[0]
            back = np.linalg.inv(place)
        elif key in self.cache:
            return self.cache[key], place
        out = []
        # A board is hundreds of tiny parts, never seen as close as the rest.
        levels = QUALITY["board"] if item.finish == "pcb" else self.levels
        for level in range(len(LEAN)):
            bymat: dict[int, list] = {}
            for node, part, m in parts:
                own = node.color or part.color
                for g in at_level(part, levels, level, item.finish in ("electronics", "pcb")):
                    pos = g.pos @ m[:3, :3].T + m[:3, 3]
                    if item.warp:
                        first = pos @ item.world[:3, :3].T + item.world[:3, 3]
                        if len(gone := item.warp.lost(first)):
                            raise SystemExit(f"{item.node.path}: has corners in a band taken out, near {gone[0].round(1)}")
                        pos = item.warp(first)
                        pos = pos @ back[:3, :3].T + back[:3, 3]
                    pos = pos @ AXES.T * MM
                    nrm = g.nrm @ m[:3, :3].T
                    if item.warp:
                        nrm = item.warp.normals(first, nrm @ item.world[:3, :3].T) @ item.world[:3, :3]
                    nrm = nrm @ AXES.T
                    mat = self.material(item.finish, g.color or own)
                    bymat.setdefault(mat, []).append((pos, nrm, g.tri))
            prims = []
            for mat, gs in bymat.items():
                start = np.cumsum([0] + [len(g[0]) for g in gs[:-1]])
                tri = np.concatenate([g[2] + s for g, s in zip(gs, start)])
                pos, nrm = (np.concatenate([g[k] for g in gs]) for k in (0, 1))
                prims.append((mat, pos, nrm, tri))
            count = sum(len(p[3]) for p in prims)
            if level == 3 and count > 0.8 * out[-1][1]:
                out.append((-1, out[-1][1]))  # not worth a level: viewers use the one before
                continue
            # Equal parts stretched in the same way come out equal: keep one.
            same = tuple((m, (np.round(p, 6) + 0.0).tobytes(), t.tobytes()) for m, p, _, t in prims)
            if item.warp and same in self.stretched:
                mesh = self.stretched[same]
            else:
                mesh = self.glb.mesh(f"{item.name}__lod{level}", prims) if prims else -1
            if item.warp:
                self.stretched[same] = mesh
            out.append((mesh, count))
        if not item.warp:
            self.cache[key] = out
        return out, place

    def add(self, item: Item) -> None:
        item.name = item.name or part_name(item.node)
        lods, place = self.meshes(item)
        if lods[0][0] < 0:
            print(f"  skipped, no surfaces: {item.node.path}")
            return
        lo, hi = item.box()
        extras = {"cad_path": item.node.path, "bbox_mm": [r3(lo), r3(hi)], "source": item.source,
                  "license": item.license, "finish": item.finish, **item.extras}  # fmt: skip
        place = place.copy()
        place[:3, 3] -= self.origin
        n = self.glb.node(item.name, self.group(item.group), to_gltf(place), extras=extras)
        for level, (mesh, count) in enumerate(lods):
            if mesh >= 0:
                self.glb.node(f"{item.name}__lod{level}", n, mesh=mesh,
                              extras={"lod": level, "triangles": count})  # fmt: skip
        self.stats.append({"name": item.name, "group": item.group, "finish": item.finish,
                           "source": item.source, "mesh": lods[0][0], "extras": item.extras,
                           "triangles": [c for _, c in lods]})  # fmt: skip

    def write(self, path: Path) -> None:
        size = self.glb.write(path)
        levels = range(len(LEAN))
        unique = {s["mesh"]: s["triangles"] for s in self.stats}
        drawn = [sum(s["triangles"][i] for s in self.stats) for i in levels]
        stored = [sum(t[i] for t in unique.values()) for i in levels]
        print(f"{path.name}: {len(self.stats)} parts, {len(unique)} different, "
              f"{size / 1e6:.1f} MB; triangles drawn {drawn}, stored {stored}")  # fmt: skip


_triangles: dict = {}


def at_level(part: Part, levels: list, level: int, detailed: bool) -> list[Mesh]:
    """One Mesh per color, the same colors in the same order at every level."""
    if level == 0:
        return triangles(part, levels[0])
    key = (part.key, tuple(levels), level, detailed)
    if key not in _triangles:
        finer = triangles(part, levels[1])
        start = np.cumsum([0] + [len(g.pos) for g in finer[:-1]])
        got = lean(Solid(np.concatenate([g.pos for g in finer]), np.concatenate([g.nrm for g in finer]),
                         np.concatenate([g.tri + s for g, s in zip(finer, start)]),
                         np.repeat(np.arange(len(finer)), [len(g.tri) for g in finer])),
                   LEAN[level], detailed) if finer else None  # fmt: skip
        if got is None:
            _triangles[key] = finer if level == 1 else triangles(part, levels[2])
        else:
            out = []
            for k, g in enumerate(finer):
                used, tri = np.unique(got.tri[got.color == k], return_inverse=True)
                out.append(Mesh(got.pos[used], got.nrm[used], tri.reshape(-1, 3), g.color))
            _triangles[key] = out
    return _triangles[key]


def triangles(part: Part, q: Quality) -> list[Mesh]:
    key = (part.key, q)
    if key not in _triangles:
        # Threads and thin springs would eat the budget: coarsen what's too dense to matter.
        for _ in range(4):
            got = mesh_shape(part.shape, part.face_colors, q)
            count = sum(len(g.tri) for g in got)
            if count < 4000 or count < 45 * sum(area(g) for g in got):
                break
            q = Quality(q.distance * 1.7, q.angle * 1.5, q.smallest * 1.7)
        _triangles[key] = got
    return _triangles[key]


def area(m: Mesh) -> float:
    a = m.pos[m.tri]
    return float(np.linalg.norm(np.cross(a[:, 1] - a[:, 0], a[:, 2] - a[:, 0]), axis=1).sum() / 2)


def r3(v) -> list:
    return [round(float(x), 3) for x in v]


def clean_name(name: str) -> str:
    """CAD names keep their words; only the ":3" copy number of an occurrence goes."""
    return re.sub(r":\d+$", "", name).strip() or "unnamed"


def part_name(node: Node) -> str:
    """A part's name. Printed parts made of one solid are often called SOLID: use the group's."""
    names = [clean_name(n) for n in node.path.split("/")]
    if len(names) > 1 and re.fullmatch(r"(SOLID|COMPOUND)( ?\(\d+\))*", names[-1]):
        return names[-2]
    return clean_name(node.name)


def leaves(root: Node):
    for node, world in root.walk():
        if node.part:
            yield node, world


def _match(path: str, patterns: list[str]) -> bool:
    """Patterns are name paths below the file's top node; `*` also crosses "/"."""
    return any(fnmatch.fnmatchcase(path, x) for p in patterns for x in (p, f"{p}/*"))


def _within(node: Node, world: np.ndarray, room: dict) -> bool:
    if not room:
        return True
    middle = sum(bbox(node, world)) / 2
    return all(low <= middle["xyz".index(axis)] <= high for axis, (low, high) in room.items())


def split(node: Node, names: list[str]) -> list[Node]:
    """A part made of several solids, as one part per name."""
    solids, ex = [], TopExp_Explorer(node.part.shape, TopAbs_SOLID)
    while ex.More():
        solids.append(ex.Current())
        ex.Next()
    if len(solids) != len(names):
        raise SystemExit(f"{node.path}: {len(solids)} solids, {len(names)} names")
    out = []
    for name in dict.fromkeys(names):
        whole, build = TopoDS_Compound(), BRep_Builder()
        build.MakeCompound(whole)
        for s, n in zip(solids, names):
            if n == name:
                build.Add(whole, s)
        part = Part(f"{node.part.key}/{name}", name, whole, node.part.color, node.part.face_colors)
        out.append(Node(name, f"{node.path}/{name}", node.local, part, node.color))
    return out


def carve(node: Node, world: np.ndarray, spec: dict) -> list[Node]:
    axis = "xyz".index(spec["axis"])
    base = np.insert(np.array(spec["center"], float), axis, spec["between"][0])
    way = np.eye(3)[axis]
    tool = gp_Ax2(gp_Pnt(*map(float, base)), gp_Dir(*map(float, way)))
    cylinder = BRepPrimAPI_MakeCylinder(tool, spec["radius"], spec["between"][1] - spec["between"][0]).Shape()
    back = gp_Trsf()
    back.SetValues(*(float(v) for v in np.linalg.inv(world)[:3].flat))
    cylinder = BRepBuilderAPI_Transform(cylinder, back, True).Shape()
    out = []
    for name, cut in ((spec["name"], BRepAlgoAPI_Common), (spec.get("rest", "frame"), BRepAlgoAPI_Cut)):
        shape = cut(node.part.shape, cylinder).Shape()
        part = Part(f"{node.part.key}+{name}", name, shape, node.part.color)
        out.append(Node(name, f"{node.path}/{name}", node.local, part, node.color))
    return out


def _lay_chain(spec: dict, parts: list, axis: int, reach: list, ends: list, before: dict, least: int) -> list:
    normal = np.array(spec["normal"], float)
    loose = []  # each end part's pivot, as drawn, and how far the part has moved since
    for end in ends:
        moved = end.box()[0] - before[id(end)][0]
        for p in chains.pivots(end, normal).values():
            loose.append((p - moved, moved))
    all_pivots = [p for i in parts for p in chains.pivots(i, normal).values()]
    mine = [(p, m) for p, m in loose if min(np.linalg.norm(p - q) for q in all_pivots) < 1.0]
    if len(mine) != 2:
        raise SystemExit(f"{parts[0].node.path}: found {len(mine)} chain ends, need 2")
    (a, da), (b, db) = mine
    chain = chains.ordered(parts, normal, a)
    way = chain[0].b - chain[0].a
    n = max(least, chains.fewest(a + da, b + db, way, axis, reach, float(np.linalg.norm(way))))
    if n == least:
        return parts

    def copy(item: Item, world, k: int) -> Item:
        node = replace(item.node, path=f"{item.node.path}+{k}")
        return replace(item, node=node, world=world, name=part_name(item.node),
                       extras={**item.extras, "note": "not in the CAD: its chain is too short for this travel"})  # fmt: skip

    return chains.lay(chain, a + da, b + db, normal, n, copy)


def _rules(table: dict) -> list:
    return [(re.compile(k, re.I), v) for k, v in table.items()]


def _finish(rel: str, node: Node, rules: list, colors: dict) -> str:
    """The first rule that fits, then finishes.py, then the CAD's color."""
    color = node.color or node.part.color or next(iter(node.part.face_colors.values()), None)
    by_color = colors.get(fin.srgb_hex(color), "unknown") if color else "unknown"
    got = next((f for r, f in rules if r.search(rel)), None)
    if isinstance(got, dict):  # {"color" = finish, "." = the rest}
        got = got.get(fin.srgb_hex(color) if color else "", got["."])
    if got is None:
        got = fin.finish_of(node.name)
        got = by_color if got == "unknown" else got
    return by_color if got == "by_color" else got


def read_assembly(path: Path, sources: dict, frame: Path | None = None) -> tuple[dict, list[Item]]:
    """Items of an assembly file. Each [[use]] takes parts from one source:

    source   id in catalog/sources.toml or catalog/schema/sources.toml
    file     which of the source's files, if it has more than one; for "made", a name made.py knows
    group    where the parts go in the tree, such as "tap_moving/extruder"
    pick     name paths below the top node to take (default: all); drop: ones to leave out
    within   {x = [low, high]}: only parts whose middle is there, in the file's own axes, to tell apart
             parts with the same name
    move     mm, applied after `rotate`
    rotate   3 x 3 matrix, rows, in CAD axes
    merge    one name: join everything picked into a single part (circuit boards)
    as       finish of a merged part (default: pcb)
    finish   {"regex on the part's path" = "finish name"}, tried in order before finishes.py;
             "by_color" looks the CAD color up in [colors]
    rename   {"regex on the part's path" = "new name"}
    split    {"regex on the part's path" = ["name", ...]}: make each solid of a part a part of its
             own, named in the file's order; the same name again joins it to the last one
    carve    {"regex" = {name, axis = "y", center = [x, z], radius, between = [low, high]}}: cut what's
             inside that cylinder (in the assembly's axes) out of a part as a part of its own, such
             as a fan's blades out of its frame
    note     text kept in extras, such as "stand-in for ..."
    part_id  id in the parts catalog, kept in extras
    tag      goes in front of the parts' paths, to tell apart parts that are used more than once

    [finish], [rename] and [colors] (finish = [CAD colors]) at the top hold for every [[use]].
    [[include]] file, groups: also take another assembly file's [[use]]s that go into those groups. `move`
    puts them somewhere else, in mm.

    With a [resize] table the assembly can be made in other sizes; resize.py has the rules. A size
    is a frame.toml that names this file: `assembly`, `name`, `size`, `grow` (mm in x, y and z),
    `build` (how far the nozzle goes) and `skirts` (which of the CAD's skirts to use). An assembly of
    parts that swap in for some of a frame's takes that frame's size from `frame`.

    only_size   use this [[use]] for these sizes only; skip_size: not for these
    when        {"330 330-tall" = {zone = ...}}: more settings for some sizes, added to the [[use]]'s own
    fixed       true: drawn for this size already, so leave it where `move` puts it
    zone        {"regex" = {x = 0.5}}: share of the growth a part moves by, instead of by its place
    stretch_by  {"regex" = {x = [[plane, share], ...]}}: other cut planes for a long part;
    shrink_by   the same for a smaller machine
    place       {"regex" = {y = [front share, back share]}}
    cut_out     {"regex" = {axis = "x", at = 22, mm = 25}}: take whole repeats out of a pattern;
                {axis = "x", keep = [low, high]}: keep only what's between two planes
    squeeze     {"regex" = {x = [[from, to, mm], ...]}}: squeeze a pattern between two planes

    "{skirts}" in `pick` stands for the frame file's `skirts`.

    offset      mm, moves a part away from where the CAD has it; unlike `move`, a chain follows
    shift       {"regex" = mm}: the same for some of the parts, on top of `offset`
    chain       {normal = [across the fold], travel = "z"}: the parts picked are the links of a cable
                chain. They're laid out again between its two end parts, which other [[use]]s put
                into groups ending in "chain_end", with as few links as still fold at both ends of
                the nozzle's travel along that axis; see chains.py
    """
    spec = tomllib.loads(path.read_text(encoding="utf-8"))
    if "assembly" in spec:
        size = spec
        path = (path.parent / size["assembly"]).resolve()
        spec = {**tomllib.loads(path.read_text(encoding="utf-8")), **size}
    elif frame:
        size = tomllib.loads(frame.read_text(encoding="utf-8"))
        base = tomllib.loads((frame.parent / size["assembly"]).read_text(encoding="utf-8"))
        spec = {k: base[k] for k in ("resize", "nozzle")} | size | spec | {"name": f"{spec['name']}-{size['size']}"}
    for inc in reversed(spec.get("include", [])):
        other = tomllib.loads((path.parent / inc["file"]).read_text(encoding="utf-8"))
        its = [u for u in other["use"] if u.get("group") in inc["groups"]]
        for u in its:
            by = inc.get("move", [0, 0, 0])
            u["move"] = [round(a + b, 3) for a, b in zip(u.get("move", [0, 0, 0]), by, strict=True)]
            u["finish"] = {**u.get("finish", {}), **other.get("finish", {})}
            u["rename"] = {**u.get("rename", {}), **other.get("rename", {})}
        spec["use"] = its + spec["use"]
    size = spec.get("size")
    resize = Resize(spec["resize"], spec["grow"]) if "grow" in spec else None
    colors = {c: f for f, cs in spec.get("colors", {}).items() for c in cs}
    items: list[Item] = []
    links: list[tuple] = []
    before: dict = {}
    trees: dict[tuple, Node] = {}
    for use in spec["use"]:
        if size not in use.get("only_size", [size]) or size in use.get("skip_size", []):
            continue
        for sizes, more in use.get("when", {}).items():
            for k, v in more.items() if size in sizes.split() else ():
                use[k] = {**use.get(k, {}), **v} if isinstance(v, dict) else [*use.get(k, []), *v] if k == "drop" else v
        sid = use["source"]
        which = (sid, use.get("file"))
        if which not in trees:
            if sid == "made":
                trees[which] = made.build(use["file"])
            else:
                trees[which] = load(LOCAL / "cad" / sid / use["file"] if "file" in use else find_step(sid))
        root = trees[which]
        place = np.eye(4)
        place[:3, :3] = np.array(use.get("rotate", np.eye(3)), float)
        place[:3, 3] = use.get("move", [0, 0, 0])
        rules = _rules({**use.get("finish", {}), **spec.get("finish", {})})
        names = _rules({**use.get("rename", {}), **spec.get("rename", {})})
        more = {k: use[k] for k in ("note", "part_id") if k in use}
        common = {"group": use.get("group", ""), "source": sid, "license": sources[sid]["license"]}
        pick = [p.replace("{skirts}", spec.get("skirts", "")) for p in use.get("pick", ["*"])]
        picked = []
        for node, world in leaves(root):
            rel = node.path[len(root.path) + 1 :] or node.name
            if "tag" in use:
                node = replace(node, path=f"{root.path}/{use['tag']}/{rel}")
            if _match(rel, pick) and not _match(rel, use.get("drop", [])) and _within(node, world, use.get("within", {})):
                into = next((v for k, v in use.get("split", {}).items() if re.search(k, rel)), None)
                cut = next((v for k, v in use.get("carve", {}).items() if re.search(k, rel)), None)
                for one in split(node, into) if into else carve(node, place @ world, cut) if cut else [node]:
                    picked.append((one, world, rel if one is node else f"{rel}/{one.name}"))
        if not picked:
            raise SystemExit(f"{path.name}: nothing picked from {sid} by {pick}")
        if "merge" in use:
            kids = [Node(n.name, n.path, w, n.part, n.color) for n, w, _ in picked]
            whole = Node(use["merge"], root.path, np.eye(4), children=kids)
            items.append(Item(whole, place, finish=use.get("as", "pcb"), name=use["merge"],
                              extras=more, merged=[(k, k.local) for k in kids], **common))  # fmt: skip
            continue
        first = len(items)
        for node, world, rel in picked:
            finish = _finish(rel, node, rules, colors)
            name = next((v for r, v in names if r.search(rel)), "")
            item = Item(node, place @ world, finish=finish, name=name, extras=more, **common)
            before[id(item)] = item.box()
            if resize and not use.get("fixed") and "chain" not in use:
                item.node, item.world, item.warp = resize.apply(rel, node, item.world, use)
            by = np.array(use.get("offset", [0, 0, 0]), float)
            by += next((v for k, v in use.get("shift", {}).items() if re.search(k, rel)), [0, 0, 0])
            if by.any():
                item.world = item.world.copy()
                item.world[:3, 3] += by
                item.warp = item.warp and item.warp.moved(by)
            items.append(item)
        if "chain" in use:
            links.append((use["chain"], items[first:]))
    if "nozzle" in spec:
        nozzle = np.array(spec["nozzle"]["at"], float)
        if resize:
            nozzle += [spec["nozzle"]["zone"][a] * g for a, g in zip("xyz", resize.grow)]
        spec["origin"] = [round(float(v), 3) for v in nozzle]
    for chain, parts in links:
        axis = "xyz".index(chain["travel"])
        # Klipper's limits go a little past the build area: a 330's Y does by 5 mm.
        reach = [v - spec["origin"][axis] for v in (-5.0, spec["build"][axis] + 10.0)]
        least = 0 if resize else len(parts)  # the drawn size keeps the CAD's links, and gets more if it's short
        laid = _lay_chain(chain, parts, axis, reach, [i for i in items if i.group.endswith("chain_end")], before, least)
        items = [i for i in items if not any(i is p for p in parts)] + laid
    if resize:

        def copy(item: Item, axis: int, mm: float, n: int) -> Item:
            world = item.world.copy()
            world[axis, 3] += mm
            node = Node(item.node.name, f"{item.node.path}+{n}", item.node.local, item.node.part, item.node.color)
            return replace(item, node=node, world=world, name=part_name(item.node),
                           extras={**item.extras, "note": "not in the CAD: this machine's rail is longer"})  # fmt: skip

        more, gone = rail_screws(items, resize, before, copy)
        items = [i for i in items if not any(i is g for g in gone)] + more
    return spec, items


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("source", nargs="?")
    ap.add_argument("--assembly", type=Path)
    ap.add_argument("--frame", type=Path, help="frame.toml whose size the assembly's parts must fit")
    ap.add_argument("-o", "--out", type=Path)
    ap.add_argument("--quality", choices=QUALITY, help="default: the assembly's own, or close")
    ap.add_argument("--singles", action="store_true", help="also write each different part alone")
    args = ap.parse_args()
    start = time.time()
    sources = published()
    if args.assembly:
        spec, items = read_assembly(args.assembly, sources, args.frame)
        name = spec["name"]
    else:
        root = load(find_step(args.source))
        name, spec = args.source, {}
        items = [Item(n, w, "/".join(n.path.split("/")[1:-1]), args.source,
                      sources[args.source]["license"], fin.finish_of(n.name))
                 for n, w in leaves(root)]  # fmt: skip
    print(f"{name}: {len(items)} parts read in {time.time() - start:.1f} s")
    note = {"name": name, "axes": "glTF x = CAD x, y = CAD z, z = -CAD y; meters"}
    if "origin" in spec:
        note |= {"origin_mm": spec["origin"]} | ({"size": spec["size"]} if "size" in spec else {})
    quality = args.quality or spec.get("quality", "close")
    w = Writer(name, quality, note, spec.get("origin", (0, 0, 0)))
    for item in items:
        w.add(item)
    out = args.out or LOCAL / "models" / f"{name}.glb"
    w.write(out)
    if args.singles:
        done = set()
        for item in items:
            key = (item.node.part.key if item.node.part else item.name, item.finish)
            if key in done:
                continue
            done.add(key)
            one = Writer(item.name, quality, note)
            one.add(Item(item.node, np.eye(4), "", item.source, item.license, item.finish,
                         item.name, item.extras, item.merged))  # fmt: skip
            if one.stats:
                safe = re.sub(r"[^A-Za-z0-9.+-]+", "_", item.name).strip("_")
                one.glb.write(out.with_suffix("") / f"{safe}.glb")
    print(f"done in {time.time() - start:.1f} s")


if __name__ == "__main__":
    main()
