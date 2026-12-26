"""Tests of the CAD tools that need no downloads and no models.

    uv run --project tools/cad python -I tools/cad/test_cad.py
"""

import json
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import chains  # noqa: E402
import manifold3d as m3  # noqa: E402
from geometry import cylinders, part_box  # noqa: E402
from lean import Solid, _closed, lean  # noqa: E402
from mesh import LEAN  # noqa: E402
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut  # noqa: E402
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder  # noqa: E402
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt  # noqa: E402
from paths import CATALOG  # noqa: E402
from resize import Warp, lengthen, split_growth  # noqa: E402
from xcaf import Node, Part  # noqa: E402


class Chains(unittest.TestCase):
    def test_pivots_keep_their_pitch_and_reach_the_end(self):
        start, stop, way = np.array([0.0, 0, 0]), np.array([76.0, 0, 98]), np.array([0.0, 0, 1])
        p, radius = chains.path_joints(start, stop, way, 26, 20.0)
        self.assertAlmostEqual(radius, 38.0)
        self.assertTrue(np.allclose(np.linalg.norm(np.diff(p, axis=0), axis=1), 20.0, atol=0.01))
        self.assertLess(np.linalg.norm(p[-1] - stop), 0.1)

    def test_a_chain_that_is_too_short_is_refused(self):
        with self.assertRaises(SystemExit):
            chains.path_joints(np.zeros(3), np.array([76.0, 0, 400]), np.array([0.0, 0, 1]), 10, 20.0)


class Resizing(unittest.TestCase):
    def test_only_points_past_a_cut_move(self):
        w = Warp((((100.0, 100.0, 50.0), (200.0, 200.0, 50.0)), (), ()))
        got = w(np.array([[99.0, 5, 5], [150, 5, 5], [201, 5, 5]]))
        self.assertEqual(got[:, 0].tolist(), [99.0, 200.0, 301.0])
        self.assertEqual(got[:, 1:].tolist(), [[5.0, 5.0]] * 3)

    def test_a_smaller_machine_loses_a_band_that_must_be_empty(self):
        w = Warp((((100.0, 100.0, -25.0),), (), ()))
        self.assertEqual(w(np.array([[99.0, 0, 0], [130, 0, 0]]))[:, 0].tolist(), [99.0, 105.0])
        self.assertEqual(len(w.lost(np.array([[99.0, 0, 0], [110, 0, 0], [130, 0, 0]]))), 1)

    def test_a_squeezed_slope_gets_steeper(self):
        w = Warp((((0.0, 20.0, -10.0),), (), ()))
        a, b = w(np.array([[0.0, 0, 0], [20, 20, 0]]))
        n = w.normals(np.array([[10.0, 10, 0]]), np.array([[-1.0, 1, 0]]) / np.sqrt(2))[0]
        self.assertAlmostEqual(float(n @ (b - a)), 0.0, places=9)
        self.assertAlmostEqual(float(np.linalg.norm(n)), 1.0, places=9)

    def test_rails_are_split_the_way_they_are_sold(self):
        self.assertEqual(split_growth(100, 20), (5, 0))
        self.assertEqual(split_growth(-50, 25), (-2, 0))
        self.assertEqual(split_growth(-50, 20), (-3, 5))
        self.assertEqual(split_growth(250, 20), (12, 5))

    def rail(self, length: float, facing: float = 1.0) -> tuple[float, float, list]:
        """(start, end, holes) in the machine's axes of a 300 mm rail made another length."""
        bar = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 0), 300.0, 9.0, 6.5).Shape()
        for n in range(15):
            at = gp_Ax2(gp_Pnt(10 + 20 * n, 4.5, -1), gp_Dir(0, 0, 1))
            bar = BRepAlgoAPI_Cut(bar, BRepPrimAPI_MakeCylinder(at, 1.75, 9).Shape()).Shape()
        world = np.diag([facing, facing, 1.0, 1.0])
        world[0, 3] = 0 if facing > 0 else 300
        rail = lengthen(Node("rail", "rail", np.eye(4), part=Part(f"{length}+#1", "rail", bar, None)), world, 20, length - 300)
        x = lambda v: round(float(world[0, 0] * v + world[0, 3]), 2)  # noqa: E731
        lo, hi = part_box(rail.part)
        return *sorted((x(lo[0]), x(hi[0]))), sorted({x(c.point[0]) for c in cylinders(rail.part, 1.0) if c.hole})

    def test_a_rail_keeps_its_start_and_its_hole_spacing(self):
        for facing in (1.0, -1.0):
            for length, first, count in ((400, 10, 20), (380, 10, 19), (550, 15, 27), (250, 15, 12)):
                start, end, holes = self.rail(length, facing)
                self.assertEqual((start, end), (0.0, float(length)), f"{length} mm, facing {facing}")
                self.assertEqual(holes, [float(first + 20 * n) for n in range(count)], f"{length} mm, facing {facing}")


def solid(body) -> Solid:
    mesh = body.calculate_normals(50).to_mesh()
    v, t = np.array(mesh.vert_properties, float), np.array(mesh.tri_verts, int)
    return Solid(v[:, :3], v[:, 3:6], t, np.zeros(len(t), int))


class LeanLevels(unittest.TestCase):
    def test_a_screw_becomes_a_few_triangles_inside_the_real_one(self):
        head = m3.Manifold.cylinder(3, 2.75, 2.75, 64) - m3.Manifold.cylinder(2, 1.25, 1.25, 6).translate((0, 0, 1.5))
        screw = solid(head + m3.Manifold.cylinder(8.5, 1.5, 1.5, 64).translate((0, 0, -8)))
        real = _closed(screw)
        for level, most in ((2, 130), (3, 80)):
            got = lean(screw, LEAN[level])
            self.assertLess(len(got.tri), most)
            self.assertLess((_closed(got) - real).volume(), 0.02 * real.volume())
            self.assertGreater(_closed(got).volume(), 0.7 * real.volume())
            self.assertTrue(np.allclose(np.linalg.norm(got.nrm, axis=1), 1, atol=1e-3))

    def test_corners_keep_the_normals_of_their_own_face(self):
        box = solid(m3.Manifold.cube((40, 30, 20)).refine(6))
        got = lean(box, LEAN[2])
        self.assertEqual(len(got.tri), 12)
        a, b, c = (got.pos[got.tri[:, k]] for k in range(3))
        flat = np.cross(b - a, c - a)
        flat /= np.linalg.norm(flat, axis=1, keepdims=True)
        for k in range(3):
            self.assertTrue(np.allclose(np.einsum("ij,ij->i", got.nrm[got.tri[:, k]], flat), 1, atol=1e-3))

    def test_every_color_stays(self):
        body = solid(m3.Manifold.cube((40, 30, 20)).refine(40))
        middle = body.pos[body.tri].mean(1)
        body.color = (np.linalg.norm(middle - [20, 15, 20], axis=1) < 1.0).astype(int)
        self.assertEqual(set(body.color), {0, 1})
        for level in (1, 2, 3):
            self.assertEqual(set(lean(body, LEAN[level]).color), {0, 1})


class Voron(unittest.TestCase):
    """The committed structure.json files."""

    def test_every_size_is_there(self):
        self.assertEqual(sorted(p.parent.name for p in CATALOG.glob("voron24-*/structure.json")),
                         sorted(p.parent.name for p in CATALOG.glob("voron24-*/frame.toml")))  # fmt: skip

    def test_chains_still_fold_at_the_ends_of_travel(self):
        for path in CATALOG.glob("voron24-*/structure.json"):
            with self.subTest(path.parent.name):
                self.fold(json.loads(path.read_text(encoding="utf-8")))

    def fold(self, s: dict):
        rest, build = np.array(s["model"]["origin"]), s["build"]
        follows = {"frame": (0, 0, 0), "gantry": (0, 0, 1), "x_beam": (0, 1, 1), "toolhead": (1, 1, 1)}
        for c in s["chains"]:
            for end in ("min", "max"):
                move = np.array(build[end]) - rest
                a, b = (np.array(c[k]["at"]) + move * follows[c[k]["body"]] for k in ("from", "to"))
                way = np.array(c["from"]["dir"])
                if c["kind"] != "chain":  # loose: it only has to reach the far corner with some to spare
                    spare = 1.02 if "bend_radius" in c else 1.15  # one that slides needs less
                    self.assertGreater(c["length"], spare * np.linalg.norm(b - a), f"{c['id']} is too short")
                    continue
                along = (b - a) @ way
                across = np.linalg.norm(b - a - along * way)
                spare = c["length"] - np.pi * across / 2 - abs(along)
                self.assertGreater(spare, 0, f"{c['id']} is {-spare:.1f} mm short at {end}")


if __name__ == "__main__":
    unittest.main()
