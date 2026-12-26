"""Make a part's coarser detail levels from a finer mesh.

- Screws, nuts, inserts, bearings: their outline is turned round their axis with a few sides. The
  outline is the one that fits inside the part at every angle, so the result hardly sticks out.
- Everything else: edges are joined up for as long as the surface stays within a tolerance. Corners
  that remain keep the CAD's own normals.

Parts whose triangles don't close can't be done: lean() returns None.
"""

from dataclasses import dataclass

import manifold3d as m3
import numpy as np

ROUND_UP_TO = 70.0  # mm; bigger parts aren't turned
SHARP = 0.6  # cosine: a normal further off than this belongs to another face
FIRST_ID = m3.Manifold.reserve_ids(64)  # one for each of a part's colors


@dataclass(frozen=True)
class Lean:
    """One coarser level."""

    within: float  # how far the surface may be off, mm
    small: float  # the same for parts under 25 mm and for devices full of tiny detail
    sides: int = 0  # of a turned part; 0: don't turn
    inside: bool = False  # pull it in until nothing sticks out: for shadows


@dataclass
class Solid:
    pos: np.ndarray
    nrm: np.ndarray
    tri: np.ndarray
    color: np.ndarray  # which of the part's colors each triangle has


def lean(s: Solid, to: Lean, detailed: bool = False) -> Solid | None:
    body = _closed(s)
    if body is None:
        return None
    size = np.array(body.bounding_box()).reshape(2, 3)
    diagonal = float(np.linalg.norm(size[1] - size[0]))
    best = _read(body.simplify(to.small if diagonal < 25 or detailed else to.within), s)
    if to.sides and len(set(s.color)) == 1 and diagonal < ROUND_UP_TO and (turned := _turned(body, size, to)):
        got = _smooth(turned, s.color[0])
        best = got if len(got.tri) < len(best.tri) else best
        inside = best is got
    else:
        inside = False
    if len(best.tri) > 0.95 * len(s.tri):
        return s
    if to.inside and not inside:
        best = _pulled_in(best, body, to.small)
    return _all_colors(best, s)


def _closed(s: Solid) -> m3.Manifold | None:
    """The mesh as a solid. Positions only: with normals along, manifold3d 4.0 crashes on some screws."""
    points, same = np.unique(np.round(s.pos, 4), axis=0, return_inverse=True)
    t = same.ravel()[s.tri]
    whole = (t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])
    t, color = t[whole], s.color[whole]
    order = np.argsort(color, kind="stable")
    t, color = t[order], color[order]
    kinds, starts = np.unique(color, return_index=True)
    mesh = m3.Mesh(points.astype(np.float32), t.astype(np.uint32),
                   run_index=np.append(starts * 3, len(t) * 3).astype(np.uint32),
                   run_original_id=(FIRST_ID + kinds).astype(np.uint32))  # fmt: skip
    try:
        body = m3.Manifold(mesh)
    except m3.ManifoldError:
        return None
    return None if body.is_empty() or body.volume() <= 0 else body


def _read(body: m3.Manifold, s: Solid) -> Solid:
    """The body's triangles, each corner with the CAD's normal there that fits the triangle best."""
    mesh = body.to_mesh()
    pos, tri = np.array(mesh.vert_properties, float)[:, :3], np.array(mesh.tri_verts, int)
    color = np.full(len(tri), s.color[0])
    if len(set(s.color)) > 1:
        ends = np.array(mesh.run_index, int) // 3
        for k, a, b in zip(np.array(mesh.run_original_id, int), ends[:-1], ends[1:]):
            color[a:b] = k - FIRST_ID
    corner = pos[tri]
    flat = np.cross(corner[:, 1] - corner[:, 0], corner[:, 2] - corner[:, 0])
    flat /= np.maximum(np.linalg.norm(flat, axis=1, keepdims=True), 1e-12)
    points, at = np.unique(np.round(s.pos, 4).astype(np.float32) + np.float32(0), axis=0, return_inverse=True)
    order = np.argsort(at.ravel(), kind="stable")
    count = np.bincount(at.ravel(), minlength=len(points))
    start = np.cumsum(np.append(0, count[:-1]))
    where = _rows(points, pos.astype(np.float32) + np.float32(0))
    # Every corner beside every normal the CAD has at its place.
    point, f = where[tri].ravel(), np.repeat(flat, 3, axis=0)
    many = np.where(point >= 0, count[point], 1)
    group = np.repeat(np.arange(len(point)), many)
    nth = np.arange(len(group)) - np.repeat(np.cumsum(many) - many, many)
    normal = np.where((point >= 0)[group, None], s.nrm[order[np.minimum(start[point][group] + nth, len(order) - 1)]], f[group])
    fits = np.einsum("ij,ij->i", normal, f[group])
    best = np.lexsort((fits, group))[np.cumsum(many) - 1]
    chosen = np.where((fits[best] > SHARP)[:, None], normal[best], f)
    whole, new = np.unique(np.hstack([tri.reshape(-1, 1), np.round(chosen, 4)]), axis=0, return_inverse=True)
    nrm = whole[:, 1:] / np.maximum(np.linalg.norm(whole[:, 1:], axis=1, keepdims=True), 1e-12)
    return Solid(pos[whole[:, 0].astype(int)], nrm, new.reshape(-1, 3), color)


def _rows(among: np.ndarray, rows: np.ndarray) -> np.ndarray:
    """Index of each row in a table without repeats, or -1."""
    both, same = np.unique(np.vstack([among, rows]), axis=0, return_inverse=True)
    index = np.full(len(both), -1)
    index[same.ravel()[: len(among)]] = np.arange(len(among))
    return index[same.ravel()[len(among) :]]


def _smooth(body: m3.Manifold, color: int) -> Solid:
    mesh = body.calculate_normals(50).to_mesh()
    v = np.array(mesh.vert_properties, float)
    nrm = v[:, 3:6] / np.maximum(np.linalg.norm(v[:, 3:6], axis=1, keepdims=True), 1e-12)
    tri = np.array(mesh.tri_verts, int)
    return Solid(v[:, :3], nrm, tri, np.full(len(tri), color))


def _turned(body: m3.Manifold, box: np.ndarray, to: Lean) -> m3.Manifold | None:
    """The part as a turned shape, if it's nearly one."""
    middle, size = box.mean(0), box[1] - box[0]
    best = None
    for a in range(3):
        b, c = (a + 1) % 3, (a + 2) % 3
        if abs(size[b] - size[c]) > 0.16 * max(size[b], size[c]):
            continue
        # The axis goes to Y, and planes through it are cut at Z = 0.
        turn = np.zeros((3, 4))
        turn[0, b] = turn[1, a] = 1
        turn[2, c] = -1
        up = body.translate(tuple(-middle)).transform(turn)
        reach, tall = float(max(size[b], size[c])), 2 * float(size[a]) + 2
        half = m3.CrossSection.square((reach, tall)).translate((0, -tall / 2))
        outline = None
        for k in range(12):
            cut = up.rotate((0, k * 30.0 + 0.7, 0)).slice(0.0) ^ half
            outline = cut if outline is None else outline ^ cut
        outline = outline.simplify(to.small / 2)
        if outline.is_empty():
            continue
        made = outline.revolve(to.sides)
        ends = np.array(made.bounding_box()).reshape(2, 3)[:, 2]
        if made.volume() < 0.7 * body.volume() or np.ptp(ends) < size[a] - 2 * to.small:
            continue
        back = np.zeros((3, 4))
        back[a, 2] = back[b, 0] = back[c, 1] = 1
        back[:, 3] = middle
        made = made.transform(back)
        if best is None or made.volume() > best.volume():
            best = made
    return best


def _pulled_in(lean_one: Solid, body: m3.Manifold, most: float) -> Solid:
    """Moves corners inward by as much as the leaner shape sticks out of the real one."""
    try:
        solid = _closed(lean_one)
        out = solid - body if solid else None
    except m3.ManifoldError:
        return lean_one
    if out is None or out.is_empty() or out.surface_area() < 1e-6:
        return lean_one
    # Mean thickness of what sticks out; its deepest point is about twice that.
    depth = min(4 * out.volume() / out.surface_area(), most)
    welded, same = np.unique(np.round(lean_one.pos, 4), axis=0, return_inverse=True)
    a, b, c = (lean_one.pos[lean_one.tri[:, k]] for k in range(3))
    flat = np.cross(b - a, c - a)
    way = np.zeros_like(welded)
    for k in range(3):
        np.add.at(way, same.ravel()[lean_one.tri[:, k]], flat)
    way /= np.maximum(np.linalg.norm(way, axis=1, keepdims=True), 1e-9)
    return Solid(lean_one.pos - depth * way[same.ravel()], lean_one.nrm, lean_one.tri, lean_one.color)


def _all_colors(got: Solid, s: Solid) -> Solid:
    """Every level needs the same colors, so one that vanished gets its largest triangle back."""
    for k in sorted(set(s.color) - set(got.color)):
        mine = s.tri[s.color == k]
        p = s.pos[mine]
        big = mine[np.argmax(np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1))]
        n = len(got.pos)
        got = Solid(np.vstack([got.pos, s.pos[big]]), np.vstack([got.nrm, s.nrm[big]]),
                    np.vstack([got.tri, [n, n + 1, n + 2]]), np.append(got.color, k))  # fmt: skip
    return got
