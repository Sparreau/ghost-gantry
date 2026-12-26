"""How much a printed part weighs: its CAD volume, less the air inside its infill.

    uv run python printed.py <file.step> [--match text] [--density 1.07] [--walls 1.6] [--infill 0.4]

The A4T and Voron notes both ask for four 0.4 mm walls and 40% infill, so everything deeper than
1.6 mm counts as 40% full. Density is 1.07 g/cm3 for ASA; ABS is 1.04.
"""

import argparse
import sys

import numpy as np
from scipy.ndimage import distance_transform_edt

from cad import read_step


def fill(points: np.ndarray, faces: np.ndarray, pitch: float) -> np.ndarray:
    """Voxels inside a closed mesh, found by counting surface crossings along Z in each column."""
    lo, hi = points.min(0) - pitch, points.max(0) + pitch
    nx, ny, nz = (np.ceil((hi - lo) / pitch).astype(int)) + 1
    # Off the grid by an odd amount, so columns don't run exactly along edges.
    gx = lo[0] + pitch * (np.arange(nx) + 0.31337)
    gy = lo[1] + pitch * (np.arange(ny) + 0.27183)
    turns = np.zeros((nx, ny, nz + 1), np.int32)
    a, b, c = points[faces[:, 0]], points[faces[:, 1]], points[faces[:, 2]]
    area = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
    for t in np.flatnonzero(np.abs(area) > 1e-12):
        pa, pb, pc, s = a[t], b[t], c[t], area[t]
        i0, i1 = np.searchsorted(gx, [min(pa[0], pb[0], pc[0]), max(pa[0], pb[0], pc[0])])
        j0, j1 = np.searchsorted(gy, [min(pa[1], pb[1], pc[1]), max(pa[1], pb[1], pc[1])])
        if i0 == i1 or j0 == j1:
            continue
        x, y = gx[i0:i1, None], gy[None, j0:j1]
        u = ((x - pa[0]) * (pc[1] - pa[1]) - (pc[0] - pa[0]) * (y - pa[1])) / s
        v = ((pb[0] - pa[0]) * (y - pa[1]) - (x - pa[0]) * (pb[1] - pa[1])) / s
        ii, jj = np.nonzero((u >= 0) & (v >= 0) & (u + v <= 1))
        z = pa[2] + u[ii, jj] * (pb[2] - pa[2]) + v[ii, jj] * (pc[2] - pa[2])
        k = np.clip(np.ceil((z - lo[2]) / pitch - 0.5).astype(int), 0, nz)
        np.add.at(turns, (ii + i0, jj + j0, k), -1 if s > 0 else 1)
    return np.cumsum(turns, axis=2)[:, :, :nz] > 0


def printed_grams(points, faces, volume_cm3, density=1.07, walls=1.6, infill=0.4, pitch=0.4):
    inside = fill(points, faces, pitch)
    if not inside.any():
        return volume_cm3 * density, 0.0
    deep = float((distance_transform_edt(inside, sampling=pitch) > walls).sum() / inside.sum())
    return volume_cm3 * density * (1 - (1 - infill) * deep), deep


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("--match", default="")
    ap.add_argument("--density", type=float, default=1.07)
    ap.add_argument("--walls", type=float, default=1.6)
    ap.add_argument("--infill", type=float, default=0.4)
    args = ap.parse_args()
    for path in args.files:
        for s in read_step(path):
            if args.match.lower() not in s.name.lower():
                continue
            v = s.volume_mm3() / 1000
            points, faces = s.mesh(0.05, 0.3)
            grams, deep = printed_grams(points, faces, v, args.density, args.walls, args.infill)
            print(f"{s.name[-80:]:<80} {v:7.2f} cm3  {100 * deep:3.0f}% infill  {grams:6.1f} g")


if __name__ == "__main__":
    main()
