"""Cable chains: find each link's two pivots, and lay the links out again between moved ends.

A chain here leaves its first end in a straight run, folds back in a half circle and returns to its
second end. The fold's radius is half the distance between the two runs.
"""

from dataclasses import dataclass

import numpy as np
from geometry import world_cylinders


@dataclass
class Link:
    item: object
    a: np.ndarray  # pivot on the side of the first end
    b: np.ndarray


def pivots(item, normal: np.ndarray) -> dict:
    """A link's pivots by kind: {"hole": point, "pin": point}. Real pivots come in small sizes,
    2 to 4 mm across the radius; the rounded ends of the link are bigger."""
    out = {}
    for hole in (True, False):
        pts = [c for c in world_cylinders(item.node, item.world, 2.5)
               if c.hole == hole and abs(c.axis @ normal) > 0.999 and 2 < c.radius < 4]  # fmt: skip
        if pts:
            out["hole" if hole else "pin"] = np.mean([c.point for c in pts], 0)
    return out


def ordered(items: list, normal: np.ndarray, first: np.ndarray) -> list[Link]:
    """The links from the end nearest `first` on, each with its two pivots."""
    left = [(i, pivots(i, normal)) for i in items]
    for i, p in left:
        if len(p) != 2:
            raise SystemExit(f"{i.node.path}: {len(p)} kinds of pivot, not a chain link")
    out, at = [], first
    while left:
        i, p, kind = min(((i, p, k) for i, p in left for k in p), key=lambda x: np.linalg.norm(x[1][x[2]] - at))
        if np.linalg.norm(p[kind] - at) > 1.0:
            raise SystemExit(f"{i.node.path}: {np.linalg.norm(p[kind] - at):.1f} mm from the next link")
        other = p["pin" if kind == "hole" else "hole"]
        out.append(Link(i, p[kind], other))
        at = other
        left = [x for x in left if x[0] is not i]
    return out


def path_joints(start, stop, way, n: int, pitch: float) -> tuple[np.ndarray, float]:
    """n + 1 pivots, `pitch` apart, from start along `way`, round a half circle and back to stop.
    Returns them and the fold's radius."""
    gap = stop - start
    across = gap - (gap @ way) * way
    radius = np.linalg.norm(across) / 2
    side = across / (2 * radius)

    def place(s, run):
        if s <= run:
            return start + way * s
        turn = (s - run) / radius
        if turn <= np.pi:
            return start + way * (run + radius * np.sin(turn)) + side * radius * (1 - np.cos(turn))
        return start + across + way * (run - (s - run - np.pi * radius))

    def joints(run):
        out, s = [start], 0.0
        for _ in range(n):
            lo, hi = s, s + pitch * 1.6  # the chord to the next pivot is one pitch long
            for _ in range(40):
                mid = (lo + hi) / 2
                lo, hi = (mid, hi) if np.linalg.norm(place(mid, run) - out[-1]) < pitch else (lo, mid)
            s = (lo + hi) / 2
            out.append(place(s, run))
        return np.array(out)

    lo, hi = max(0.0, gap @ way), max(0.0, gap @ way) + n * pitch
    for _ in range(50):  # a longer first run leaves the last pivot further from the end
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if (joints(mid)[-1] - stop) @ way < 0 else (lo, mid)
    out = joints((lo + hi) / 2)
    miss = np.linalg.norm(out[-1] - stop)
    if miss > 0.5:
        raise SystemExit(f"a chain of {n} links misses its end by {miss:.1f} mm")
    return out, radius


def fewest(start, stop, way, axis: int, reach: list, pitch: float) -> int:
    """The fewest links that still fold when the second end has moved to either end of its travel,
    `reach` mm from where it is now."""
    way = np.round(way / np.linalg.norm(way), 1)
    gap = stop - start
    across = np.linalg.norm(gap - (gap @ way) * way)
    far = max(abs(gap @ way + way[axis] * r) for r in reach)
    return int(np.ceil((far + np.pi * across / 2) / pitch + 1e-6))


def _frame(a, b, normal):
    x = b - a
    x = x - (x @ normal) * normal
    x /= np.linalg.norm(x)
    m = np.eye(4)
    m[:3, :3], m[:3, 3] = np.column_stack([x, normal, np.cross(x, normal)]), a
    return m


def lay(links: list[Link], start, stop, normal, n: int, copy) -> list:
    """Moves the links onto a new path between start and stop. Returns the n used, copies included."""
    pitch = float(np.median([np.linalg.norm(k.b - k.a) for k in links]))
    way = np.round((links[0].b - links[0].a) / np.linalg.norm(links[0].b - links[0].a), 2)
    way /= np.linalg.norm(way)
    level = lambda p: p + ((start - p) @ normal) * normal  # noqa: E731  the chain lies in one plane
    joints, _ = path_joints(start, level(stop), way, n, pitch)
    new, spare = [], links[0]
    base = [np.linalg.inv(_frame(k.a, k.b, normal)) @ k.item.world for k in links]
    for i in range(n):
        frame = _frame(joints[i], joints[i + 1], normal)
        if i < len(links):
            links[i].item.world = frame @ base[i]
        else:
            new.append(copy(spare.item, frame @ base[0], i - len(links) + 1))
    return [k.item for k in links[:n]] + new
