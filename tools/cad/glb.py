"""Write a glTF binary file with numpy. Only what the CAD import needs: named nodes in a tree,
shared meshes, one primitive per material, plain float32 positions and normals."""

import json
import struct
import tempfile
from pathlib import Path

import numpy as np

FLOAT, U32, U16 = 5126, 5125, 5123


class Glb:
    def __init__(self, generator: str, extras: dict | None = None):
        self.doc = {"asset": {"version": "2.0", "generator": generator}, "scene": 0,
                    "scenes": [{"nodes": []}], "nodes": [], "meshes": [], "materials": [],
                    "accessors": [], "bufferViews": [], "buffers": []}  # fmt: skip
        if extras:
            self.doc["asset"]["extras"] = extras
        self.chunks: list[bytes] = []
        self.size = 0
        self._materials: dict[str, int] = {}

    def _accessor(self, a: np.ndarray, target: int, kind: str, ctype: int, bounds=False) -> int:
        raw = a.tobytes()
        self.doc["bufferViews"].append(
            {"buffer": 0, "byteOffset": self.size, "byteLength": len(raw), "target": target})  # fmt: skip
        raw += b"\0" * (-len(raw) % 4)
        self.chunks.append(raw)
        self.size += len(raw)
        acc = {"bufferView": len(self.doc["bufferViews"]) - 1, "componentType": ctype,
               "count": len(a), "type": kind}  # fmt: skip
        if bounds:
            acc["min"], acc["max"] = a.min(0).tolist(), a.max(0).tolist()
        self.doc["accessors"].append(acc)
        return len(self.doc["accessors"]) - 1

    def material(self, name: str, color, metallic=0.0, roughness=0.6, **more) -> int:
        """`color` is linear RGBA. The same name always means the same material."""
        if name not in self._materials:
            m = {"name": name, "pbrMetallicRoughness": {
                "baseColorFactor": [round(float(c), 4) for c in color],
                "metallicFactor": metallic, "roughnessFactor": roughness}, **more}  # fmt: skip
            if color[3] < 0.999:
                m["alphaMode"] = "BLEND"
            self.doc["materials"].append(m)
            self._materials[name] = len(self.doc["materials"]) - 1
        return self._materials[name]

    def mesh(self, name: str, primitives: list[tuple[int, np.ndarray, np.ndarray, np.ndarray]]) -> int:
        """primitives: (material, positions n x 3, normals n x 3, triangles m x 3)."""
        prims = []
        for mat, pos, nrm, tri in primitives:
            small = len(pos) < 65535
            prims.append({
                "attributes": {
                    "POSITION": self._accessor(pos.astype("<f4"), 34962, "VEC3", FLOAT, True),
                    "NORMAL": self._accessor(nrm.astype("<f4"), 34962, "VEC3", FLOAT)},
                "indices": self._accessor(tri.reshape(-1).astype("<u2" if small else "<u4"),
                                          34963, "SCALAR", U16 if small else U32),
                "material": mat})  # fmt: skip
        self.doc["meshes"].append({"name": name, "primitives": prims})
        return len(self.doc["meshes"]) - 1

    def node(self, name: str, parent: int | None = None, matrix: np.ndarray | None = None,
             mesh: int | None = None, extras: dict | None = None) -> int:  # fmt: skip
        n: dict = {"name": name}
        if matrix is not None and not np.allclose(matrix, np.eye(4), atol=1e-9):
            t, q = matrix[:3, 3], quaternion(matrix[:3, :3])
            n["translation"] = [round(float(v), 9) for v in t]
            n["rotation"] = [round(float(v), 9) for v in q]
        if mesh is not None:
            n["mesh"] = mesh
        if extras:
            n["extras"] = extras
        self.doc["nodes"].append(n)
        i = len(self.doc["nodes"]) - 1
        if parent is None:
            self.doc["scenes"][0]["nodes"].append(i)
        else:
            self.doc["nodes"][parent].setdefault("children", []).append(i)
        return i

    def write(self, path: Path) -> int:
        self.doc["buffers"] = [{"byteLength": self.size}] if self.size else []
        for k in ("meshes", "materials", "accessors", "bufferViews", "buffers"):
            if not self.doc[k]:
                del self.doc[k]
        text = json.dumps(self.doc, separators=(",", ":"), ensure_ascii=False).encode()
        text += b" " * (-len(text) % 4)
        total = 12 + 8 + len(text) + (8 + self.size if self.size else 0)
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            part = Path(stream.name)
        try:
            self._write(part, text, total)
            part.chmod(0o644)
            part.replace(path)
        finally:
            part.unlink(missing_ok=True)
        return total

    def _write(self, path: Path, text: bytes, total: int) -> None:
        with path.open("wb") as f:
            f.write(struct.pack("<4sII", b"glTF", 2, total))
            f.write(struct.pack("<I4s", len(text), b"JSON") + text)
            if self.size:
                f.write(struct.pack("<I4s", self.size, b"BIN\0"))
                f.writelines(self.chunks)


def quaternion(r: np.ndarray) -> np.ndarray:
    """Unit quaternion x, y, z, w of a rotation matrix. Refuses mirrors and scales."""
    if abs(np.linalg.det(r) - 1) > 1e-4:
        raise ValueError(f"not a rotation, determinant {np.linalg.det(r):.5f}")
    k = np.array([
        [r[0, 0] - r[1, 1] - r[2, 2], 0, 0, 0],
        [r[0, 1] + r[1, 0], r[1, 1] - r[0, 0] - r[2, 2], 0, 0],
        [r[0, 2] + r[2, 0], r[1, 2] + r[2, 1], r[2, 2] - r[0, 0] - r[1, 1], 0],
        [r[2, 1] - r[1, 2], r[0, 2] - r[2, 0], r[1, 0] - r[0, 1], r[0, 0] + r[1, 1] + r[2, 2]],
    ])  # fmt: skip
    w, v = np.linalg.eigh(k)  # uses the lower triangle
    q = v[:, -1]
    return q if q[3] >= 0 else -q


def read(path: Path) -> tuple[dict, bytes]:
    """The JSON and binary parts of a .glb file."""
    b = path.read_bytes()
    n = struct.unpack_from("<I", b, 12)[0]
    doc = json.loads(b[20 : 20 + n])
    return doc, b[20 + n + 8 :]


def array(doc: dict, blob: bytes, accessor: int) -> np.ndarray:
    a = doc["accessors"][accessor]
    v = doc["bufferViews"][a["bufferView"]]
    width = {"SCALAR": 1, "VEC3": 3}[a["type"]]
    dtype = {FLOAT: "<f4", U32: "<u4", U16: "<u2"}[a["componentType"]]
    out = np.frombuffer(blob, dtype, a["count"] * width, v.get("byteOffset", 0))
    return out.reshape(-1, width) if width > 1 else out
