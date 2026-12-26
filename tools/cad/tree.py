"""Print the parts in a STEP file: names, sizes and centers, in mm.

    uv run --project tools/cad python -I tools/cad/tree.py <source id> [--depth N] [--all]

Repeated siblings are counted on one line unless --all is given.
"""

import argparse
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from geometry import bbox  # noqa: E402
from xcaf import find_step, load  # noqa: E402


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--depth", type=int, default=99)
    ap.add_argument("--all", action="store_true")
    args = ap.parse_args()
    t = time.time()
    root = load(find_step(args.source))
    print(f"read in {time.time() - t:.1f} s")
    n = [0, set()]

    def show(node, world, depth):
        if node.part:
            n[0] += 1
            n[1].add(node.part.key)
        if depth <= args.depth:
            lo, hi = bbox(node, world)
            size = " x ".join(f"{v:.1f}" for v in hi - lo)
            mid = ", ".join(f"{v:.1f}" for v in (hi + lo) / 2)
            kind = f"part {node.part.key.split('#')[1]}" if node.part else f"{len(node.children)} children"
            print(f"{'  ' * depth}{node.name}  [{size}] at ({mid})  {kind}")
        seen = {}
        for c in node.children:
            seen.setdefault(c.part.key if c.part else id(c), []).append(c)
        for group in seen.values():
            for c in group if args.all else group[:1]:
                show(c, world @ c.local, depth + 1)
            if len(group) > 1 and not args.all:
                n[0] += len(group) - 1
                if depth < args.depth:
                    print(f"{'  ' * (depth + 1)}... x{len(group)} {group[0].name}")

    show(root, root.local, 0)
    print(f"{n[0]} parts placed, {len(n[1])} different shapes")


if __name__ == "__main__":
    main()
