"""Triangle meshes for the parts, in each part's own frame.

Reads the part's CAD file (local/cad) or a converted model (local/models/<name>.glb), and keeps
the triangles in local/catalog/mesh/ because reading the whole 2.4 takes minutes.
"""

import hashlib
import json
import os
import re
import struct
from functools import cache
from pathlib import Path

import numpy as np
from scipy.spatial import ConvexHull, QhullError

import cad
import paths
from travel import Solid

DEVIATION = 0.02  # mm: how far a mesh may be from the CAD surface
DEVIATION_LARGE = 0.05  # for the frame and gantry
STORE = paths.OUT / "mesh"
# Docker can own local/catalog on Linux. Keep the native cache outside that mount.
if not os.access(next(p for p in (STORE, *STORE.parents) if p.exists()), os.W_OK):
    STORE = paths.LOCAL / "native-cache" / "mesh"


@cache
def solids(file: Path) -> tuple[tuple[str, np.ndarray, np.ndarray], ...]:
    """Every solid in a file: its CAD path, points in millimeters, and triangles."""
    if file.suffix == ".glb":
        return tuple(_glb(file))
    dev = DEVIATION_LARGE if file.stat().st_size > 50e6 else DEVIATION
    stat = file.stat()
    key = hashlib.sha256(f"{file}|{stat.st_size}|{stat.st_mtime_ns}|{dev}|2".encode()).hexdigest()[:16]
    kept = STORE / f"{key}.npz"
    if not kept.exists():
        names, points, faces = [], [], []
        for s in cad.read_step(file):
            p, f = s.mesh(dev, 0.3)
            if len(f):
                names.append(s.name)
                points.append(p)
                faces.append(f)
        STORE.mkdir(parents=True, exist_ok=True)
        part = kept.with_suffix(".part.npz")
        np.savez_compressed(
            part, names=np.array(names), np_=[len(p) for p in points], nf=[len(f) for f in faces],
            points=np.concatenate(points), faces=np.concatenate(faces).astype(np.int32),
        )  # fmt: skip
        part.replace(kept)
    z = np.load(kept)
    p = np.split(z["points"], np.cumsum(z["np_"])[:-1])
    f = np.split(z["faces"], np.cumsum(z["nf"])[:-1])
    return tuple(zip(z["names"].tolist(), p, f, strict=True))


def _glb(file: Path):
    """The full-detail nodes of a converted model, back in CAD millimeters with Z up."""
    raw = file.read_bytes()
    size = struct.unpack("<I", raw[12:16])[0]
    doc, blob = json.loads(raw[20 : 20 + size]), raw[28 + size :]
    kinds = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}

    def array(i):
        a = doc["accessors"][i]
        v = doc["bufferViews"][a["bufferView"]]
        width = {"SCALAR": 1, "VEC3": 3}[a["type"]]
        kind = np.dtype(kinds[a["componentType"]])
        start, step = v.get("byteOffset", 0) + a.get("byteOffset", 0), v.get("byteStride", width * kind.itemsize)
        rows = np.ndarray((a["count"], width), kind, blob, start, (step, kind.itemsize))
        return np.array(rows)

    out = []

    def walk(i, place, path):
        node = doc["nodes"][i]
        here = np.eye(4)
        if "matrix" in node:
            here = np.array(node["matrix"]).reshape(4, 4).T
        else:
            x, y, z, w = node.get("rotation", [0, 0, 0, 1])
            turn = np.array(
                [
                    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
                ]
            )
            here[:3, :3] = turn * np.array(node.get("scale", [1, 1, 1]))
            here[:3, 3] = node.get("translation", [0, 0, 0])
        place = place @ here
        extras = node.get("extras", {})
        if "cad_path" in extras:
            # The converter numbers repeats, as in "Gantry:1/X Axis:1". The part files' filters don't.
            path = re.sub(r":\d+(?=/|$)", "", f"{extras['cad_path']}/{node['name']}")
        if "mesh" in node and extras.get("lod", 0) == 0:
            for prim in doc["meshes"][node["mesh"]]["primitives"]:
                p = array(prim["attributes"]["POSITION"]) @ place[:3, :3].T + place[:3, 3]
                p = np.stack([p[:, 0], -p[:, 2], p[:, 1]], 1) * 1000
                out.append((path, p, array(prim["indices"]).reshape(-1, 3).astype(np.int32)))
        for child in node.get("children", []):
            walk(child, place, path)

    for root in doc["scenes"][doc.get("scene", 0)]["nodes"]:
        walk(root, np.eye(4), "")
    return out


def cad_file(part: dict) -> Path | None:
    name = part.get("cad", {}).get("file")
    if not name:
        return None
    file = paths.MODELS / name.removeprefix("models:") if name.startswith("models:") else paths.CAD / name
    return file if file.is_file() else None


def printer_model(name: str) -> tuple[Path, np.ndarray] | None:
    """A whole converted printer, such as voron24-330, and where its origin is in the CAD's coordinates."""
    file, facts = paths.MODELS / f"{name}.glb", paths.CATALOG / name / "structure.json"
    if not (file.is_file() and facts.is_file()):
        return None
    return file, np.array(json.loads(facts.read_text(encoding="utf-8"))["model"]["origin"], float)


def chosen(part: dict):
    """The part's solids in its CAD file's own coordinates."""
    yield from _filtered(part, solids(cad_file(part)))


def from_printer(part: dict, name: str) -> list[Solid] | None:
    """The part's solids in a printer of its real size, in the coordinates of Voron's own model."""
    model = printer_model(name)
    if model is None:
        return None
    file, origin = model
    return [Solid(n, p + origin, f) for n, p, f in _filtered(part, solids(file))]


def fingerprint(part: dict, name: str) -> str | None:
    """Changes when this part's shape in a converted printer does, not when something else in the file does."""
    model = printer_model(name)
    if model is None:
        return None
    file, origin = model
    stat = file.stat()
    what = [str(file), stat.st_size, stat.st_mtime_ns, origin.tolist(), part["cad"]]
    kept = STORE / f"{hashlib.sha256(json.dumps(what, sort_keys=True).encode()).hexdigest()[:16]}.txt"
    if not kept.exists():
        h = hashlib.sha256(f"{carriage_face(name):.2f}".encode())
        for s in from_printer(part, name):
            h.update(s.name.encode())
            h.update(np.round(s.points * 50).astype(np.int32).tobytes())
            h.update(s.faces.tobytes())
        STORE.mkdir(parents=True, exist_ok=True)
        kept.write_text(h.hexdigest()[:16], encoding="utf-8")
    return kept.read_text(encoding="utf-8")


@cache
def carriage_face(name: str) -> float:
    """How far back a converted printer draws the front face of the X carriage's block."""
    file, origin = printer_model(name)
    return float(min(p[:, 1].min() for n, p, _ in solids(file) if "/X Carriage/MGN12H" in n) + origin[1])


def _filtered(part: dict, found):
    c = part["cad"]
    for name, p, f in found:
        path = f"/{name}/"
        if c.get("only") and not any(t in path for t in c["only"]):
            continue
        if any(t in path for t in c.get("skip", [])):
            continue
        middle = (p.min(0) + p.max(0)) / 2
        if any(not a <= middle["xyz".index(k)] <= b for k, (a, b) in c.get("box", {}).items()):
            continue
        yield name, p, f


def placed(part: dict) -> list[Solid] | None:
    """The part's solids in its own frame, or None when there's no file or it hasn't been placed."""
    c = part.get("cad", {})
    if "origin" not in c or cad_file(part) is None:
        return None
    turn = np.zeros((3, 3))
    for row, word in enumerate(c.get("axes", "x y z").split()):
        turn[row, "xyz".index(word[-1])] = -1 if word[0] == "-" else 1
    out = []
    for name, p, f in chosen(part):
        q = (p - np.array(c["origin"], float)) @ turn.T
        flipped = np.linalg.det(turn) < 0
        if c.get("mirror"):
            q = q * [-1, 1, 1]
            flipped = not flipped
        s = Solid(name, q, f[:, ::-1] if flipped else f)
        out.append(hull(s) if c.get("hull") else s)
    if not out:
        raise ValueError(f"{part['id']}: nothing in {c['file']} matches its `only` and `skip`")
    return out


def hull(s: Solid) -> Solid:
    """The tightest convex skin around a solid. Never smaller than the solid itself."""
    try:
        h = ConvexHull(s.points)
    except QhullError:  # a flat sliver
        return s
    # Qhull doesn't order its triangles' corners, and nothing here needs it to.
    return Solid(s.name, s.points, h.simplices.astype(np.int32))


def stretched(solid: Solid, by: dict[str, float], middle: float = 127.0) -> Solid:
    """A part drawn for a 250 bed, made longer: everything past the middle moves out."""
    p = solid.points.copy()
    for axis, d in by.items():
        k = "xyz".index(axis)
        p[p[:, k] > middle, k] += d
    return Solid(solid.name, p, solid.faces)
