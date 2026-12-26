"""Check a resized machine: known lengths, and that nothing came apart.

    uv run --project tools/cad python -I tools/cad/check_size.py catalog/voron24-330/frame.toml

1. Lengths against sizes.toml beside the assembly, which says where each number comes from.
2. Every screw, nut and pin that sits in or on something round in the drawn size (same axis, side by
   side) must still have as many such neighbors in the new size. A part moved by the wrong share
   leaves its screws behind.
"""

import argparse
import re
import sys
import tomllib
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from geometry import cylinders  # noqa: E402
from paths import sources as published  # noqa: E402
from step2glb import read_assembly  # noqa: E402

FASTENER = re.compile(r"SHCS|BHCS|FHCS|T-nut|Insert|Hex Nut|Screw|Shaft|Knurled|Pin\b", re.I)
SKIP = ("belts", "chains")


def rounds(item) -> list[tuple]:
    """(point, axis, radius, half length) of an item's round faces, where they end up."""
    out = []
    turn, move = item.world[:3, :3], item.world[:3, 3]
    for c in cylinders(item.node.part, 3.0):
        p, a = turn @ c.point + move, turn @ c.axis
        if item.warp:
            p = item.warp(p)
        out.append((p, a, c.radius, c.length / 2))
    return out


def neighbors(items: list) -> dict[str, set[str]]:
    """For each fastener, the other parts with a round face on the same axis that it reaches."""
    grid = defaultdict(list)
    faces = []
    for n, i in enumerate(items):
        if i.group.startswith(SKIP) or not i.node.part:
            continue
        for p, a, r, h in rounds(i):
            k = int(np.argmax(np.abs(a)))
            faces.append((n, p, a, r, h, k))
            q = np.delete(p, k)
            grid[(k, *np.round(q / 2).astype(int))].append(len(faces) - 1)
    out: dict[str, set] = {}
    for n, p, a, r, h, k in faces:
        if not FASTENER.search(items[n].node.path.split("/")[-1]) and not FASTENER.search(items[n].name):
            continue
        mine = out.setdefault(items[n].node.path, set())
        x, y = np.round(np.delete(p, k) / 2).astype(int)
        for near in [(x + i, y + j) for i in (-1, 0, 1) for j in (-1, 0, 1)]:
            for f in grid.get((k, *near), ()):
                m, q, b, _, g, _ = faces[f]
                off = q - p
                along = off @ a
                if m != n and abs(a @ b) > 0.999 and np.linalg.norm(off - along * a) < 0.12 and abs(along) < h + g + 0.5:
                    mine.add(items[m].node.path)
    return out


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("frame", type=Path)
    args = ap.parse_args()
    sources = published()
    frame = tomllib.loads(args.frame.read_text(encoding="utf-8"))
    folder = (args.frame.parent / frame["assembly"]).parent
    known = tomllib.loads((folder / "sizes.toml").read_text(encoding="utf-8"))
    spec, new = read_assembly(args.frame, sources)
    size = spec["size"]
    print(f"{spec['name']}: lengths are {'published' if size in known['published'] else 'worked out from the published sizes'}")
    wrong = 0
    for s in known["size"]:
        got = [i for i in new if re.search(s["part"], i.node.path)]
        want = [v + s.get("cad_bigger", 0) for v in s["mm"][size]]
        off = 0.0
        for i in got:
            lo, hi = i.box()
            off = max(off, float(np.abs(np.sort(hi - lo)[::-1][: len(want)] - want).max()))
        ok = got and off < 0.6 and len(got) == s.get("count", len(got))
        wrong += not ok
        print(f"{'ok   ' if ok else 'WRONG'} {s['what']}: {len(got)} x {' x '.join(map(str, want))} mm, off by "
              f"{off:.2f} ({s['from']})")  # fmt: skip
    if "grow" in spec:
        _, old = read_assembly(folder.parent / f"{folder.name}-250" / "frame.toml", sources)
        was, now = neighbors(old), neighbors(new)
        lost = {p: was[p] - now.get(p, set()) for p in was if p in now and len(now[p]) < len(was[p])}
        both = [p for p in was if p in now]
        print(f"{len(both)} fasteners in both sizes, {sum(bool(was[p]) for p in both)} with something round on their "
              f"axis; {len(lost)} lost a neighbor")  # fmt: skip
        for p, gone in sorted(lost.items()):
            print(f"  WRONG {p}: no longer on the axis of {sorted(gone)[:3]}")
        wrong += len(lost)
    sys.exit(1 if wrong else 0)


if __name__ == "__main__":
    main()
