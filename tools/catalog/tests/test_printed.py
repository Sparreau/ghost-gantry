import pytest
import trimesh

import printed


def test_a_solid_block_is_walls_and_infill():
    # A 30 mm cube: 1.6 mm of wall all round, 40% inside a 26.8 mm core.
    box = trimesh.creation.box((30, 30, 30))
    grams, deep = printed.printed_grams(box.vertices, box.faces, 27.0, density=1.0, pitch=0.25)
    core = 26.8**3 / 30**3
    assert deep == pytest.approx(core, abs=0.03)
    assert grams == pytest.approx(27 * (1 - 0.6 * core), rel=0.02)


def test_a_thin_plate_is_all_wall():
    plate = trimesh.creation.box((40, 40, 3))
    grams, deep = printed.printed_grams(plate.vertices, plate.faces, 4.8, density=1.07, pitch=0.25)
    assert deep == 0 and grams == pytest.approx(4.8 * 1.07)


def test_fill_finds_a_hollow():
    outer, inner = trimesh.creation.box((20, 20, 20)), trimesh.creation.box((10, 10, 10))
    inner.invert()
    both = trimesh.util.concatenate([outer, inner])
    volume = printed.fill(both.vertices, both.faces, 0.5).sum() * 0.5**3
    assert volume == pytest.approx(8000 - 1000, rel=0.03)
