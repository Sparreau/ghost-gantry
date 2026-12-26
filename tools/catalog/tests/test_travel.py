"""Sweeps on shapes whose answers can be worked out by hand."""

import math

import numpy as np
import pytest
import trimesh

from travel import Shape, Solid, boxes_apart, gap, inside, limit, pair_by_pair, sweep, touches


def box(size, at=(0, 0, 0), name="box"):
    m = trimesh.creation.box(size)
    return Solid(name, m.vertices + np.array(at, float), m.faces)


def ball(r, at=(0, 0, 0)):
    m = trimesh.creation.icosphere(5, r)
    return Solid("ball", m.vertices + np.array(at, float), m.faces)


def one(*solids):
    return Shape(list(solids))


def test_gap_between_boxes_is_exact():
    a, b = one(box((10, 10, 10))), one(box((10, 10, 10), (30, 0, 0)))
    assert gap(a, b, (0, 0, 0)).gap == pytest.approx(20, abs=1e-6)
    assert gap(a, b, (0, 13, 14)).gap == pytest.approx(math.sqrt(20**2 + 3**2 + 4**2), abs=1e-6)
    assert gap(a, b, (20.01, 0, 0)).gap == 0
    assert gap(a, b, (19.99, 0, 0)).gap == pytest.approx(0.01, abs=1e-6)


def test_a_box_inside_another_touches():
    small, big = one(box((2, 2, 2))), one(box((20, 20, 20), name="big"))
    assert gap(small, big, (3, 0, 0)).gap == 0
    assert gap(big, small, (0, 0, 0)).gap == 0
    assert gap(small, big, (30, 0, 0)).gap == pytest.approx(19)
    assert inside(np.zeros(3), big.solids[0]) and not inside(np.array([0, 0, 11.0]), big.solids[0])


def test_ball_passing_a_ball():
    # Two balls of 5 and 8 mm: passing along X, 15 mm off to the side, they clear by 2 mm at X 40.
    a, b = one(ball(5)), one(ball(8, (40, 15, 0)))
    s = sweep(a, b, (0, 0, 0), (100, 0, 0), tol=0.05)
    assert s.gap == pytest.approx(2, abs=0.06) and s.at[0] == pytest.approx(40, abs=2)
    assert s.gap - s.error <= 2.05 and s.error <= 0.05


def test_a_thin_fin_is_not_stepped_over():
    # A 0.1 mm fin in 300 mm of travel. Sampling every millimeter would miss it nine times in ten.
    a, fin = one(box((1, 1, 1))), one(box((0.1, 5, 5), (137.313, 0, 0), "fin"))
    s = sweep(a, fin, (0, 0, 0), (300, 0, 0))
    assert s.touches and s.near.b == "fin"
    lo, hi = s.box()
    assert lo[0] == pytest.approx(137.313 - 0.55, abs=0.5) and hi[0] == pytest.approx(137.313 + 0.55, abs=0.5)
    assert lo[0] <= 137.313 - 0.55 and hi[0] >= 137.313 + 0.55


def test_blocked_corner_is_mapped_in_two_directions():
    # A 20 mm toolhead and a block reaching to X 10, Y 5: they touch until X 20 and Y 15.
    a, b = one(box((20, 20, 20))), one(box((20, 15, 20), (0, -2.5, 0)))
    s = sweep(a, b, (0, 0, 0), (200, 200, 0), cell=0.5)
    lo, hi = s.box()
    assert s.touches and lo[0] == 0 and lo[1] == 0
    assert 20 <= hi[0] <= 20.8 and 15 <= hi[1] <= 15.8
    area = sum(4 * h[0] * h[1] for _, h in s.blocked)
    assert 300 <= area <= 330


def test_sliding_along_a_door_is_exact_and_quick():
    # A ball whose front is 10 mm behind a door, moving 300 mm sideways and 300 mm up.
    a, door = one(ball(5)), one(box((800, 4, 800), (0, -17, 0), "door"))
    for tol in (0.1, 0.01):
        s = sweep(a, door, (-150, 0, 0), (150, 200, 300), tol=tol)
        assert s.gap - s.error <= 10.02 and 9.99 <= s.gap <= 10.02 + tol and s.error <= tol
        assert s.near.b == "door" and s.looks < 200


def test_travel_limit_in_front_of_a_door():
    # The same ball may come forward 10 mm. Asked for 14 mm, it has to stop 4 mm short.
    a, door = one(ball(5)), one(box((800, 4, 800), (0, -17, 0), "door"))
    where, what = limit(a, door, (-150, -14, 0), (150, 200, 300), axis=1)
    assert -10 <= where <= -9.8 and what.b == "door"
    assert limit(a, door, (-150, -9, 0), (150, 200, 300), axis=1) == (-9.0, None)
    assert touches(a, door, (0, -9.99, 0), (0, 0, 0)) and not touches(a, door, (0, -9.9, 0), (0, 0, 0))


def test_box_bound_is_never_more_than_the_real_gap():
    rng = np.random.default_rng(1)
    a = Shape([ball(rng.uniform(1, 4), rng.uniform(-10, 10, 3)) for _ in range(5)])
    b = Shape([box(rng.uniform(1, 9, 3), rng.uniform(10, 30, 3)) for _ in range(5)])
    for _ in range(50):
        c, h = rng.uniform(-5, 15, 3), rng.uniform(0, 3, 3)
        inside_cell = c + rng.uniform(-1, 1, 3) * h
        assert boxes_apart(a, b, c, h) <= gap(a, b, inside_cell).gap + 1e-9


def test_nothing_nearby_is_called_far():
    s = sweep(one(box((1, 1, 1))), one(box((1, 1, 1), (500, 0, 0))), (0, 0, 0), (10, 0, 0), far=25)
    assert s.gap == 25 and not s.touches


@pytest.mark.parametrize("seed", range(6))
def test_against_a_dense_sample(seed):
    """Random shapes: the sweep must never report more room than a brute-force search finds."""
    rng = np.random.default_rng(seed)

    def lump(middle):
        solids = []
        for i in range(4):
            m = trimesh.creation.box(rng.uniform(2, 14, 3))
            m.apply_transform(trimesh.transformations.random_rotation_matrix(rng.random(3)))
            solids.append(Solid(str(i), m.vertices + rng.uniform(-8, 8, 3) + middle, m.faces))
        return Shape(solids)

    a, b = lump(np.zeros(3)), lump(np.array([20.0, rng.uniform(14, 24), 0]))
    lo, hi = np.array([0.0, 0, 0]), np.array([40.0, 6, 0])
    s = sweep(a, b, lo, hi, tol=0.05)
    grid = [gap(a, b, (x, y, 0)).gap for x in np.linspace(0, 40, 81) for y in np.linspace(0, 6, 13)]
    if s.touches:
        for x in np.linspace(0, 40, 81):
            for y in np.linspace(0, 6, 13):
                if gap(a, b, (x, y, 0)).gap == 0:
                    assert any(abs(x - c[0]) <= h[0] + 1e-9 and abs(y - c[1]) <= h[1] + 1e-9 for c, h in s.blocked)
    else:
        assert s.gap - s.error <= min(grid) and s.gap <= min(grid) + 0.05


def test_pair_bound_is_never_more_than_the_real_gap():
    rng = np.random.default_rng(2)
    a = Shape([ball(rng.uniform(1, 4), rng.uniform(-10, 10, 3)) for _ in range(6)])
    b = Shape([ball(rng.uniform(1, 4), rng.uniform(-10, 10, 3) + (28, 0, 0)) for _ in range(6)])
    parts, helped = {}, 0
    for _ in range(40):
        c, h = rng.uniform(-6, 6, 3), rng.uniform(0, 2, 3)
        least = min(gap(a, b, c + h * rng.uniform(-1, 1, 3)).gap for _ in range(25))
        least = min(least, *(gap(a, b, c + h * np.array(s)).gap for s in ((-1, 0, 0), (1, 0, 0), (1, 1, 1), (1, -1, -1))))
        for need in (least * 0.7, least * 0.95, least + 5, np.inf):
            bound = pair_by_pair(a, b, c, h, need, parts)
            assert bound <= least + 1e-6
            helped += bound > boxes_apart(a, b, c, h) + 1e-6
    assert helped


def test_sliding_under_a_panel_beside_something_round_is_quick():
    # The gap to the panel is 5 mm everywhere. The box of the ring around it is nearer, the ring itself isn't.
    ring = trimesh.creation.annulus(180, 190, 20)
    a = one(box((20, 20, 20)))
    b = one(box((600, 600, 4), (0, 0, 17), "panel"), Solid("ring", ring.vertices + (0, 0, 14), ring.faces))
    s = sweep(a, b, (-100, -100, 0), (100, 100, 0))
    assert s.gap == pytest.approx(5, abs=1e-6) and s.near.b == "panel" and s.error <= 0.1
    assert s.looks < 2000
