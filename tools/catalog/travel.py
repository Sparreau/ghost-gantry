"""How close one shape comes to another while it moves through a box of positions.

The distance between two rigid shapes changes by at most 1 mm for each mm of travel. So if they
are 5 mm apart at the middle of a cell of positions whose corners are 3 mm away, they're at least
2 mm apart anywhere in it. Splitting only the cells where that isn't enough gives an answer with a
known error, not a sample that could step over a contact.

That bound is weak when a shape slides along a flat panel, where the gap stays the same for the
whole trip. There the boxes around the solids give the exact answer, so each cell uses whichever
bound is better. Where neither settles a cell, `pair_by_pair` lets each pair of solids use its own: the
flat panel its boxes, and the round part beside it the distance.
"""

import heapq
import itertools
from dataclasses import dataclass, field

import fcl
import numpy as np


@dataclass
class Solid:
    name: str
    points: np.ndarray
    faces: np.ndarray

    def __post_init__(self):
        self.lo, self.hi = self.points.min(0), self.points.max(0)

    def moved(self, by) -> "Solid":
        return Solid(self.name, self.points + np.asarray(by, float), self.faces)


class Shape:
    """Several closed solids that move as one."""

    def __init__(self, solids: list[Solid]):
        self.solids = solids
        self.lo = np.min([s.lo for s in solids], axis=0)
        self.hi = np.max([s.hi for s in solids], axis=0)
        self.los = np.array([s.lo for s in solids])
        self.his = np.array([s.hi for s in solids])
        points = np.concatenate([s.points for s in solids])
        starts = np.cumsum([0] + [len(s.points) for s in solids])
        faces = np.concatenate([s.faces + k for s, k in zip(solids, starts, strict=False)])
        self.owner = np.repeat(np.arange(len(solids)), [len(s.faces) for s in solids])
        self.model = _bvh(points, faces)

    def near(self, lo, hi) -> "Shape | None":
        """Only the solids whose box reaches into this one."""
        keep = [s for s in self.solids if (s.hi >= lo).all() and (s.lo <= hi).all()]
        return Shape(keep) if keep else None


def _bvh(points, faces) -> fcl.BVHModel:
    m = fcl.BVHModel()
    m.beginModel(len(points), len(faces))
    m.addSubModel(np.asarray(points, float), np.asarray(faces, np.int64))
    m.endModel()
    return m


@dataclass
class Near:
    gap: float  # 0 or less: they touch
    a: str = ""
    b: str = ""
    point: tuple | None = None  # where on b, in b's coordinates
    way: tuple | None = None  # from a to b, one unit long


def gap(a: Shape, b: Shape, move) -> Near:
    """Distance from `a`, moved by `move`, to `b`. Zero when they touch or one is inside the other."""
    move = np.asarray(move, float)
    oa, ob = fcl.CollisionObject(a.model, fcl.Transform(move)), fcl.CollisionObject(b.model, fcl.Transform())
    boxes = np.maximum(np.maximum(b.lo - (a.hi + move), (a.lo + move) - b.hi), 0)
    if not boxes.any():
        hit = fcl.CollisionResult()
        if fcl.collide(oa, ob, fcl.CollisionRequest(num_max_contacts=1, enable_contact=True), hit):
            c = hit.contacts[0]
            return Near(0.0, a.solids[a.owner[c.b1]].name, b.solids[b.owner[c.b2]].name, tuple(np.round(c.pos, 2)))
        inside = contained(a, b, move)
        if inside:
            return inside
    r = fcl.DistanceResult()
    d = float(fcl.distance(oa, ob, fcl.DistanceRequest(enable_nearest_points=True), r))
    pa, pb = (np.asarray(p, float) for p in r.nearest_points)
    way = tuple((pb - pa) / d) if d > 1e-9 else None
    return Near(d, a.solids[a.owner[r.b1]].name, b.solids[b.owner[r.b2]].name, tuple(np.round(pb, 2)), way)


def boxes_apart(a: Shape, b: Shape, c, h) -> float:
    """The solids can't be closer than their boxes are, anywhere in the cell `c` plus or minus `h`."""
    whole = np.maximum(np.maximum(b.lo - (a.hi + c + h), (a.lo + c - h) - b.hi), 0)
    lo, hi = a.los + c - h, a.his + c + h
    keep = (np.maximum(np.maximum(b.lo - hi, lo - b.hi), 0) ** 2).sum(1)
    order = np.argsort(keep)
    least = np.inf
    for part in np.array_split(order, max(1, len(order) // 200)):
        if keep[part[0]] >= least:
            break
        d = np.maximum(np.maximum(b.los - hi[part, None], lo[part, None] - b.his), 0)
        least = min(least, float((d**2).sum(2).min()))
        if least == 0:
            break
    return max(float(np.sqrt(least)), float(np.linalg.norm(whole)))


def pair_by_pair(a: Shape, b: Shape, c, h, need: float, parts: dict) -> float:
    """The solids can't be closer than this in the cell either: each pair counts by the better of the two bounds.

    Pairs whose boxes stay `need` apart count by their boxes, and only the others are measured. At the
    first that isn't `need` apart it gives up and says nothing (minus infinity): the rest could be nearer. `parts` keeps the shapes made for this, for the next cell.
    """
    lo, hi = a.los + c - h, a.his + c + h
    d = np.sqrt((np.maximum(np.maximum(b.los - hi[:, None], lo[:, None] - b.his), 0) ** 2).sum(2))
    loose = d < need
    least = float(d[~loose].min(initial=np.inf))
    for i in np.flatnonzero(loose.any(1)):
        near = tuple(np.flatnonzero(loose[i]))
        for key, whole, which in ((("a", i), a, (i,)), (("b", near), b, near)):
            if key not in parts:
                parts[key] = Shape([whole.solids[k] for k in which])
        least = min(least, gap(parts["a", i], parts["b", near], c).gap - float(np.linalg.norm(h)))
        if least < need:
            return -np.inf
    return least


def contained(a: Shape, b: Shape, move) -> Near | None:
    """A solid wholly inside another: their surfaces don't cross, so the distance alone would miss it."""
    lo, hi = a.los + move, a.his + move
    for i, j in zip(*np.nonzero((lo[:, None] >= b.los).all(2) & (hi[:, None] <= b.his).all(2)), strict=True):
        p = a.solids[i].points[0] + move
        if inside(p, b.solids[j]):
            return Near(0.0, a.solids[i].name, b.solids[j].name, tuple(np.round(p, 2)))
    for i, j in zip(*np.nonzero((lo[:, None] <= b.los).all(2) & (hi[:, None] >= b.his).all(2)), strict=True):
        p = b.solids[j].points[0]
        if inside(p - move, a.solids[i]):
            return Near(0.0, a.solids[i].name, b.solids[j].name, tuple(np.round(p, 2)))
    return None


def inside(p, s: Solid) -> bool:
    """Count the faces a slanted line from `p` crosses: odd means inside."""
    way = np.array([0.0123, 0.0217, 1.0])
    a, b, c = (s.points[s.faces[:, k]] for k in range(3))
    e1, e2 = b - a, c - a
    h = np.cross(way, e2)
    det = np.einsum("ij,ij->i", e1, h)
    ok = np.abs(det) > 1e-14
    inv = np.where(ok, 1 / np.where(ok, det, 1), 0)
    t = p - a
    u = np.einsum("ij,ij->i", t, h) * inv
    q = np.cross(t, e1)
    v = (q @ way) * inv
    w = np.einsum("ij,ij->i", e2, q) * inv
    return bool((ok & (u >= 0) & (v >= 0) & (u + v <= 1) & (w > 0)).sum() % 2)


@dataclass
class Sweep:
    gap: float  # the smallest gap found; the true one is at most `error` smaller
    error: float
    at: tuple  # the move where that is
    near: Near | None
    blocked: list = field(default_factory=list)  # cells of moves where they touch: (middle, half size)
    looks: int = 0

    @property
    def touches(self) -> bool:
        return self.gap <= 0

    def box(self) -> tuple[np.ndarray, np.ndarray] | None:
        """The smallest box around every blocked move."""
        if not self.blocked:
            return None
        lo = np.min([np.subtract(c, h) for c, h in self.blocked], axis=0)
        hi = np.max([np.add(c, h) for c, h in self.blocked], axis=0)
        return lo, hi


def sweep(a: Shape, b: Shape, lo, hi, tol: float = 0.1, cell: float = 0.5, far: float = 25.0) -> Sweep:
    """The smallest gap between `a` and `b` over every move from `lo` to `hi`.

    If they touch, also every place they do: cells no bigger than `cell`, always rounded outward,
    so a move outside the blocked cells is certain not to touch.
    Gaps over `far` aren't measured any closer: the result then says `far`.
    """
    lo, hi = np.asarray(lo, float), np.asarray(hi, float)
    b = b.near(a.lo + lo - far, a.hi + hi + far)
    if b is None:
        return Sweep(far, 0.0, tuple((lo + hi) / 2), None)
    looks = 0
    best, best_at, best_near = np.inf, None, None
    count = itertools.count()
    queue, parts = [], {}

    def push(c, h):
        nonlocal looks, best, best_at, best_near
        looks += 1
        n = gap(a, b, c)
        if n.gap < best:
            best, best_at, best_near = n.gap, tuple(c), n
        least = n.gap - np.linalg.norm(h)
        if least < min(best - tol, far):
            least = max(least, boxes_apart(a, b, c, h))
        if best > 0 and least < (need := min(best - tol, far)):
            least = max(least, pair_by_pair(a, b, c, h, need, parts))
        heapq.heappush(queue, (least, next(count), c, h, n))

    push((lo + hi) / 2, (hi - lo) / 2)
    while queue and best > 0:
        least, _, c, h, n = queue[0]
        if least >= best - tol or least >= far:
            break
        heapq.heappop(queue)
        for c2, h2 in _halves(a, b, c, h, n, best - tol):
            push(c2, h2)
    if best > 0:
        error = max(0.0, best - queue[0][0]) if queue else 0.0
        if best > far:
            return Sweep(far, 0.0, best_at, best_near, looks=looks)
        return Sweep(best, min(error, tol), best_at, best_near, looks=looks)
    # They touch somewhere: map where, starting again from the cells not yet ruled out.
    blocked, todo = [], [(c, h, n) for least, _, c, h, n in queue if least <= 0]
    while todo:
        c, h, n = todo.pop()
        if n.gap > np.linalg.norm(h):
            continue
        if 2 * h.max() <= cell:
            blocked.append((tuple(c), tuple(h)))
            continue
        if n.gap > 0 and boxes_apart(a, b, c, h) > 0:
            continue
        for c2, h2 in _halves(a, b, c, h, n, 1e-9):
            looks += 1
            todo.append((c2, h2, gap(a, b, c2)))
    return Sweep(0.0, 0.0, best_at, best_near, blocked, looks)


def touches(a: Shape, b: Shape, lo, hi, room: float = 0.05) -> Near | None:
    """The first contact found anywhere from `lo` to `hi`, or None if they stay at least `room` apart
    (closer than that counts as touching)."""
    lo, hi = np.asarray(lo, float), np.asarray(hi, float)
    b = b.near(a.lo + lo - 1, a.hi + hi + 1)
    if b is None:
        return None
    count = itertools.count()
    queue = [(0.0, next(count), (lo + hi) / 2, (hi - lo) / 2)]
    while queue:
        _, _, c, h = heapq.heappop(queue)
        n = gap(a, b, c)
        if n.gap <= room:
            return n
        if n.gap - np.linalg.norm(h) >= room or boxes_apart(a, b, c, h) >= room:
            continue
        for c2, h2 in _halves(a, b, c, h, n, room):
            heapq.heappush(queue, (boxes_apart(a, b, c2, h2), next(count), c2, h2))
    return None


def limit(a: Shape, b: Shape, lo, hi, axis: int, tol: float = 0.05) -> tuple[float, Near | None]:
    """How far along one axis, from its low end, travel has to start to touch nothing at all."""
    lo, hi = np.array(lo, float), np.array(hi, float)
    first = touches(a, b, lo, hi)
    if first is None:
        return float(lo[axis]), None
    bad, good, last = lo[axis], hi[axis], first
    while good - bad > tol:
        middle = (bad + good) / 2
        trial = lo.copy()
        trial[axis] = middle
        n = touches(a, b, trial, hi)
        bad, good, last = (bad, middle, last) if n is None else (middle, good, n)
    return float(good), last


def _halves(a: Shape, b: Shape, c, h, near: Near, need: float):
    """Split a cell in two along the side that helps most.

    A shape 10 mm behind a door only gets closer by moving toward it: splitting sideways would be
    wasted. So if shrinking one side alone would settle the cell (its boxes then stay `need`
    apart), split that side. Otherwise split the longest, leaning toward the gap's direction.
    """
    way = np.abs(near.way) if near.way else np.ones(3)
    k = int(np.argmax(h * (way + 0.25)))
    if near.way:
        for side in np.argsort(-h * way):
            thin = h.copy()
            thin[side] = 0
            if h[side] > 0 and way[side] > 0.05 and boxes_apart(a, b, c, thin) >= need:
                k = int(side)
                break
    h2 = h.copy()
    h2[k] /= 2
    for sign in (-1, 1):
        c2 = c.copy()
        c2[k] += sign * h2[k]
        yield c2, h2
