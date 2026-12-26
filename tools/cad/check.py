"""Find parts of a .glb that run into each other, and parts whose size isn't what the CAD says.

    uv run --project tools/cad python -I tools/cad/check.py model.glb [--lod 1] [--min 1.0]

Screws, inserts and pins are meant to bite into what they hold, so pairs with a fastener are
listed only with --fasteners. Volumes are in cubic mm, from the triangles of one detail level.
Parts that aren't closed solids are tested with points 0.1 mm under their surface instead.
"""

import argparse
import re
import sys
from pathlib import Path

import numpy as np
from manifold3d import Error, Manifold, ManifoldError
from manifold3d import Mesh as MMesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent))

import glb  # noqa: E402

FASTENER = re.compile(r"\bM[2-6](\.5)?(x|\b)|insert|screw|washer|\bnut\b|\bpin\b|DIN|FHCS|SHCS|BHCS", re.I)


def to_matrix(n: dict) -> np.ndarray:
    m = np.eye(4)
    x, y, z, w = n.get("rotation", (0, 0, 0, 1))
    m[:3, :3] = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    m[:3, 3] = n.get("translation", (0, 0, 0))
    return m


def parts(doc: dict, blob: bytes, lod: int):
    """Yield (path, extras, points in CAD mm, triangles) for every part."""

    def walk(i: int, world: np.ndarray, path: str):
        n = doc["nodes"][i]
        world = world @ to_matrix(n)
        kids = [doc["nodes"][c] for c in n.get("children", [])]
        level = [k for k in kids if k["name"].endswith(f"__lod{lod}")]
        here = f"{path}/{n['name']}" if path else n["name"]
        if level and "cad_path" in n.get("extras", {}):
            pos, tri, start = [], [], 0
            for p in doc["meshes"][level[0]["mesh"]]["primitives"]:
                v = glb.array(doc, blob, p["attributes"]["POSITION"]).astype(float)
                tri.append(glb.array(doc, blob, p["indices"]).astype(np.int64).reshape(-1, 3) + start)
                pos.append(v)
                start += len(v)
            v = np.concatenate(pos) @ world[:3, :3].T + world[:3, 3]
            yield here, n["extras"], np.stack([v[:, 0], -v[:, 2], v[:, 1]], 1) * 1000, np.concatenate(tri)
        else:
            for c in n.get("children", []):
                yield from walk(c, world, here)

    for i in doc["scenes"][0]["nodes"]:
        yield from walk(i, np.eye(4), "")


def solid(pos: np.ndarray, tri: np.ndarray):
    """A closed solid, or None if the triangles don't close."""
    # Points were split where normals differ: join the ones in the same place, within 1 micron.
    pairs = cKDTree(pos).query_pairs(0.001, output_type="ndarray")
    n = len(pos)
    links = coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), (n, n))
    _, label = connected_components(links, directed=False)
    _, first = np.unique(label, return_index=True)
    tri = label[tri]
    tri = tri[(tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])]
    try:
        m = Manifold(MMesh(pos[first].astype(np.float32), tri.astype(np.uint32)))
    except ManifoldError:
        return None
    return m if m.status() == Error.NoError and m.volume() > 0 else None


def inside(points: np.ndarray, pos: np.ndarray, tri: np.ndarray) -> np.ndarray:
    """Which points are inside a surface, by how much of the view it fills. Small gaps are fine."""
    out = np.zeros(len(points))
    a, b, c = (pos[tri[:, k]] for k in range(3))
    for i in range(0, len(points), 64):
        p = points[i : i + 64, None]
        u, v, w = a - p, b - p, c - p
        lu, lv, lw = (np.linalg.norm(x, axis=2) for x in (u, v, w))
        top = np.einsum("ijk,ijk->ij", u, np.cross(v, w))
        low = (lu * lv * lw + np.einsum("ijk,ijk->ij", u, v) * lw
               + np.einsum("ijk,ijk->ij", v, w) * lu + np.einsum("ijk,ijk->ij", w, u) * lv)  # fmt: skip
        out[i : i + 64] = np.arctan2(top, low).sum(1) / (2 * np.pi)
    return out > 0.5


def poke(a, b) -> tuple[int, np.ndarray] | None:
    """Points just under a's surface that are inside b: how many, and their middle."""
    pos, tri = a
    p, q, r = (pos[tri[:, k]] for k in range(3))
    n = np.cross(q - p, r - p)
    size = np.linalg.norm(n, axis=1)
    ok = size > 0.02
    at = ((p + q + r) / 3)[ok] - 0.1 * n[ok] / size[ok, None]
    lo, hi = b[0].min(0), b[0].max(0)
    at = at[((at > lo) & (at < hi)).all(1)]
    if not len(at):
        return None
    if len(at) > 1500:
        at = at[np.random.default_rng(0).choice(len(at), 1500, replace=False)]
    hit = inside(at, *b)
    return (int(hit.sum()), at[hit].mean(0)) if hit.any() else None


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("glb", type=Path)
    ap.add_argument("--lod", type=int, default=1)
    ap.add_argument("--min", type=float, default=1.0)
    ap.add_argument("--fasteners", action="store_true")
    args = ap.parse_args()
    doc, blob = glb.read(args.glb)
    origin = np.array(doc["asset"].get("extras", {}).get("origin_mm", (0, 0, 0)))
    found, off, open_ = [], [], []
    for path, extras, pos, tri in parts(doc, blob, args.lod):
        lo, hi = pos.min(0), pos.max(0)
        want = np.array(extras["bbox_mm"]) - origin
        # A box around a turned box is bigger than the part, so only "outside it" is an error.
        slack = np.maximum(want[0] - lo, hi - want[1]).max()
        if slack > 0.1:
            off.append((round(float(slack), 2), path))
        s = solid(pos, tri)
        if s is None:
            open_.append(path)
        found.append((path, lo, hi, s, (pos, tri), extras["source"]))
    print(f"{len(found)} parts; {len(open_)} aren't closed solids")
    print(f"bigger than the CAD says by over 0.1 mm: {off or 'none'}")
    for p in open_:
        print("  not closed:", p)
    hits = []
    pokes = []
    for i, (pa, la, ha, a, ma, sa) in enumerate(found):
        for pb, lb, hb, b, mb, sb in found[i + 1 :]:
            if (np.minimum(ha, hb) - np.maximum(la, lb)).min() < 0.02:
                continue
            fastener = FASTENER.search(pa.split("/")[-1]) or FASTENER.search(pb.split("/")[-1])
            if fastener and not args.fasteners:
                continue
            tag = "" if sa == sb else "  (from different files)"
            if a is None or b is None:
                got = [g for g in (poke(ma, mb), poke(mb, ma)) if g]
                if sum(g[0] for g in got) > 3:
                    pokes.append((sum(g[0] for g in got), pa, pb, got[0][1].round(1).tolist(), tag))
                continue
            both = a ^ b
            v = both.volume()
            if v >= args.min:
                box = both.bounding_box()
                mid = [round((box[k] + box[k + 3]) / 2, 1) for k in range(3)]
                hits.append((v, pa, pb, mid, tag))
    print(f"{len(hits)} pairs overlap by {args.min} mm3 or more")
    for v, pa, pb, mid, tag in sorted(hits, reverse=True):
        print(f"  {v:8.1f} mm3 at {mid}: {pa.split('/', 1)[-1]}  <>  {pb.split('/', 1)[-1]}{tag}")
    print(f"{len(pokes)} pairs with a part that isn't closed overlap by over 0.1 mm")
    for n, pa, pb, mid, tag in sorted(pokes, reverse=True):
        print(f"  {n:5d} points around {mid}: {pa.split('/', 1)[-1]}  <>  {pb.split('/', 1)[-1]}{tag}")


if __name__ == "__main__":
    main()
