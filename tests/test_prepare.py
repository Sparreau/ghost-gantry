"""Tests that need no Docker: each printer's working copy and OrcaSlicer preset, that no two
printers get in each other's way, and the test cube.

    uv run --no-project python tests/test_prepare.py
"""

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "host" / "orca")]

import make_cube  # noqa: E402
import make_preset  # noqa: E402
import prepare  # noqa: E402
from printer import Printer, names  # noqa: E402

SAVED = (
    "#*# <---------------------- SAVE_CONFIG ---------------------->\n"
    "#*# DO NOT EDIT THIS BLOCK OR BELOW. The contents are auto-generated.\n"
    "#*#\n#*# [probe]\n#*# z_offset = -1.500\n"
)
CONFIG = f"[mcu]\nserial: /dev/serial/by-id/usb-x\n\n[probe]\npin: PB6\n\n{SAVED}"


class Overrides(unittest.TestCase):
    def test_goes_above_the_saved_block(self):
        out = prepare.add_overrides(CONFIG.encode(), "[probe]\npin: PB7\n", "x").decode()
        self.assertTrue(out.endswith(SAVED))
        self.assertTrue(out.startswith(CONFIG.partition("#*#")[0]))
        self.assertEqual(prepare.parse(out)["probe"]["pin"], "PB7")

    def test_refuses_one_that_klipper_would_ignore(self):
        with self.assertRaisesRegex(prepare.PrepareError, "z_offset"):
            prepare.add_overrides(CONFIG.encode(), "[probe]\nz_offset: 0\n", "x")

    def test_works_without_a_saved_block_or_a_last_newline(self):
        out = prepare.add_overrides(b"[probe]\npin: PB6", "[probe]\npin: PB7\n", "x")
        self.assertIn(b"pin: PB6\n# -----", out)

    def test_keeps_windows_line_endings(self):
        out = prepare.add_overrides(CONFIG.replace("\n", "\r\n").encode(), "[a]\nb: 1\n", "x")
        self.assertEqual(out.count(b"\n"), out.count(b"\r\n"))

    def test_links_serial_boards_only(self):
        text = "[mcu]\nserial: /dev/a\n[mcu EBBCan]\ncanbus_uuid: 1\n[mcu pi]\nserial: /dev/b\n"
        self.assertEqual(
            prepare.serial_links([text]), {"/dev/a": "/run/dw/mcu", "/dev/b": "/run/dw/mcu-pi"}
        )


def built() -> list[str]:
    """Printers whose config is kept in config/, not made by a script."""
    return [name for name in names() if not Printer.load(name).design]


class EachPrinter(unittest.TestCase):
    def test_only_adds_the_override_block(self):
        for name in built():
            with self.subTest(name), tempfile.TemporaryDirectory() as folder:
                run = prepare.prepare(name, out=Path(folder) / "run")
                real = prepare.read_tree(Path(run["folder"]) / "real")
                config = prepare.read_tree(Path(run["folder"]) / "config")
                self.assertEqual(run["sim_name"], f"SIM {name}")
                changes = (ROOT / "printers" / name / "overrides.cfg").exists()
                self.assertEqual({p for p in real if real[p] != config[p]}, {"printer.cfg"} if changes else set())
                before, after = real["printer.cfg"].decode(), config["printer.cfg"].decode()
                if changes:
                    block = after[after.index("# ----- Simulator") : after.index(prepare.END)]
                    after = after.replace(block + prepare.END + "\n\n", "")
                self.assertEqual(after, before)
                conf = config["moonraker.conf"].decode()
                self.assertNotIn("update_manager]\n", conf.replace("No [", ""))
                self.assertIn(f"\n    {Printer.load(name).address('gateway')}\n", conf)
                self.assertNotIn("@", conf)

    def test_preset_is_for_the_simulator_only(self):
        for name in names():
            with self.subTest(name):
                preset = make_preset.make_preset(name)
                printer = Printer.load(name)
                self.assertEqual(preset["name"], f"SIM {name}")
                self.assertEqual(preset["print_host"], f"127.0.0.1:{printer.ports['mainsail']}")
                self.assertEqual(re.findall(r"\d+\.\d+\.\d+\.\d+", json.dumps(preset)),
                                 ["127.0.0.1", preset["version"]])  # fmt: skip

    def test_presets_start_uses_the_printers_macros(self):
        for name in built():
            with self.subTest(name):
                config = prepare.parse(prepare.read_config(name)["printer.cfg"].decode())
                start = Printer.load(name).orca["start"].split()
                self.assertIn("PRINT_START", start)
                self.assertIn("gcode_macro PRINT_START", config)
                plate = make_preset.make_preset(name)["printable_area"][2]
                self.assertEqual(plate, f"{config['stepper_x']['position_max']}x"
                                        f"{config['stepper_y']['position_max']}")  # fmt: skip


class Together(unittest.TestCase):
    """No two printers may share anything, so that all of them can run at once."""

    def test_nothing_is_shared(self):
        printers = [Printer.load(name) for name in names()]
        self.assertGreaterEqual(len(printers), 2)
        ports = [port for p in printers for port in p.ports.values()]
        self.assertEqual(len(ports), len(set(ports)))
        for value in ("id", "sim_name", "mainsail_url"):
            self.assertEqual(len({getattr(p, value) for p in printers}), len(printers), value)
        self.assertEqual(len({p.theme["color"].lower() for p in printers}), len(printers))
        for i, a in enumerate(printers):
            for b in printers[i + 1 :]:
                self.assertFalse(a.subnet.overlaps(b.subnet), (a.name, b.name))

    def test_ports_are_in_the_architecture(self):
        text = (ROOT / "docs" / "architecture.md").read_text(encoding="utf-8")
        for name in names():
            row = next(li for li in text.splitlines() if li.startswith(f"| `SIM {name}`"))
            for port in Printer.load(name).ports.values():
                self.assertIn(str(port), row)

    def test_no_file_names_one_printers_containers(self):
        """A container, port or address written into the code would break every other printer."""
        fixed = re.compile(r"gg-(?:v24|emu)-|\b(?:2712|2808|282[012])\d\b|10\.214\.")
        skip = {"test_prepare.py", "README.md"}
        files = [p for folder in ("host", "tests") for p in (ROOT / folder).rglob("*")
                 if p.is_file() and p.name not in skip and "__pycache__" not in p.parts]  # fmt: skip
        found = [f"{p.relative_to(ROOT)}: {m[0]}" for p in files
                 for m in fixed.finditer(p.read_text(encoding="utf-8"))]  # fmt: skip
        self.assertEqual([f for f in found if "28200" not in f], [])


class Cube(unittest.TestCase):
    def test_stays_in_its_box_and_uses_the_printers_macros(self):
        lines = make_cube.make_cube().splitlines()
        moves = [re.findall(r"([XY])([\d.]+)", line) for line in lines if line.startswith("G1 X")]
        for axis, value in (pair for move in moves for pair in move):
            self.assertTrue(155 <= float(value) <= 175, (axis, value))
        for macro in ("PRINT_START", "PRINT_END"):
            self.assertEqual(lines.count(macro), 1)
        # Probing cools the nozzle, so its last heating has to come after the leveling.
        heats = [i for i, line in enumerate(lines) if line.startswith("M109 S")]
        self.assertGreater(heats[-1], lines.index("PRINT_START"))
        self.assertEqual(lines.count(";LAYER_CHANGE"), 100)
        # 20 mm cube with 15% infill: between 15% and 60% of a solid one.
        used = sum(float(e) for e in re.findall(r"^G1 X\S+ Y\S+ E(\S+)", "\n".join(lines), re.M))
        share = used * make_cube.FILAMENT_AREA / 20**3
        self.assertTrue(0.15 < share < 0.6, share)

    def test_is_as_hot_as_the_loaded_filament_needs(self):
        rust = (ROOT / "core" / "sim-machine" / "src" / "config.rs").read_text("utf-8")
        usual = {name: float(c) for name, c in re.findall(r'name: "(\w+)".*?usual_c: ([\d.]+)', rust)}
        for material, (nozzle, _) in make_cube.TEMPERATURES.items():
            self.assertEqual(nozzle, usual[material], material)
        for name in names():
            nozzle, bed = make_cube.TEMPERATURES[Printer.load(name).material]
            lines = make_cube.make_cube(material=Printer.load(name).material).splitlines()
            self.assertIn(f"M109 S{nozzle}", lines, name)
            self.assertIn(f"M190 S{bed}", lines, name)
        self.assertIn("M109 S240", make_cube.make_cube(material="ASA", nozzle=240).splitlines())
        with self.assertRaises(ValueError):
            make_cube.make_cube(nozzle=300)


if __name__ == "__main__":
    unittest.main()
