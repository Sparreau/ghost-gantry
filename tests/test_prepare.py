"""Tests that need no Docker: each printer's working copy and OrcaSlicer preset, that no two
printers get in each other's way, and the test cube.

    uv run --no-project python tests/test_prepare.py
"""

import itertools
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "host" / "orca")]

import make_cube  # noqa: E402
import make_preset  # noqa: E402
import prepare  # noqa: E402
import printer as printers  # noqa: E402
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


class Folders(unittest.TestCase):
    """A printer is a folder in printers/, and nothing else has to know about it."""

    def setUp(self):
        self.place = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.place)
        for name in ("voron-24", "ten-color"):
            shutil.copytree(ROOT / "printers" / name, self.place / "printers" / name)
        env = mock.patch.dict(os.environ, {"DW_PRINTERS": str(self.place / "printers"), "DW_CONFIGS": ""})
        env.start()
        self.addCleanup(env.stop)

    def add(self, name: str) -> Path:
        return Path(shutil.copytree(self.place / "printers/voron-24", self.place / "printers" / name))

    def test_a_new_folder_is_on_the_page(self):
        self.add("a-voron")
        self.assertEqual([p["id"] for p in printers.for_page()], ["a-voron", "voron-24", "ten-color"], "on at first comes first")
        (self.place / "printers/leave-out.txt").write_text("ten-color\n")
        self.assertEqual(names(), ["a-voron", "voron-24"])
        self.assertEqual(printers.designs(), [])
        ten = Printer.load("ten-color").for_page()
        self.assertEqual((ten["changer"], len(ten["spools"]), ten["design"]), ("emu", 10, True))

    def test_a_name_that_docker_or_the_app_cant_use_is_refused(self):
        for name in ("My Voron", "web", "quicklook"):
            self.add(name)
            with self.assertRaisesRegex(ValueError, "lower-case"):
                Printer.load(name)

    def test_its_config_may_be_in_another_folder(self):
        own, elsewhere = self.add("a-voron") / "config", self.place / "configs/a-voron/config"
        before = prepare.read_config("a-voron")
        shutil.move(own, elsewhere)
        (elsewhere / "moonraker.conf").write_text("not a .cfg file")
        with self.assertRaisesRegex(prepare.PrepareError, "DW_CONFIGS isn't set"):
            prepare.read_config("a-voron")
        with mock.patch.dict(os.environ, {"DW_CONFIGS": str(self.place / "configs")}):
            self.assertEqual(prepare.read_config("a-voron"), before)
            self.assertEqual(printers.config_folder("voron-24"), self.place / "printers/voron-24/config", "its own wins")
            shutil.rmtree(elsewhere)
            with self.assertRaisesRegex(prepare.PrepareError, "either"):
                prepare.read_config("a-voron")

    def test_the_other_folder_can_be_named_in_env(self):
        (self.place / ".env").write_text("OTHER=1\nDW_CONFIGS='C:/my configs'\n")
        with mock.patch.dict(os.environ), mock.patch.object(printers, "ROOT", self.place):
            del os.environ["DW_CONFIGS"]
            self.assertEqual(printers.setting("DW_CONFIGS"), "C:/my configs")

    def test_the_app_starts_each_of_them(self):
        """start.cmd and start.sh write the same list, as neither may need more than Docker."""
        self.add("a-voron")
        self.add("b-voron")
        self.add("123")
        shell = shutil.which("sh") or shutil.which("bash", path=r"C:\Program Files\Git\bin")
        ways = {"start.sh": [shell, "start.sh", "--list"] if shell else None,
                "start.cmd": ["cmd", "/d", "/c", str(self.place / "start.cmd"), "--list"] if os.name == "nt" else None}  # fmt: skip
        for (script, command), newline in itertools.product(ways.items(), ("\n", "\r\n")):
            if not command:
                continue
            with self.subTest(script, newline=newline):
                (self.place / "printers/leave-out.txt").write_text("ten-color\nb-voron\n", newline=newline)
                self.assertEqual(names(), ["123", "a-voron", "voron-24"])
                shutil.copy(ROOT / script, self.place)
                run = subprocess.run(command, cwd=self.place, capture_output=True, text=True, stdin=subprocess.DEVNULL)
                self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
                lines = (self.place / "local/printers.yaml").read_text("utf-8").splitlines()[1:]
                wanted = ["services:"]
                for p in names():
                    wanted += [f'  "{p}":', "    extends: { file: compose.yaml, service: printer }", "    profiles: !reset []",
                               f"    hostname: SIM-{p}", f'    environment: {{ DW_PRINTER: "{p}" }}',
                               f'    volumes: ["{p}:/home/dw/printer_data", "{p}-state:/data"]']  # fmt: skip
                wanted += ["volumes:", *(line for p in names() for line in (f'  "{p}":', f'  "{p}-state":'))]
                self.assertEqual([line.rstrip() for line in lines], wanted)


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
        rows = dict(re.findall(r"(?m)^\| `SIM ([\w-]+)`(.*)$", text))
        self.assertLessEqual({"voron-24", "ten-color"}, set(rows), "a printer of your own needn't be in it")
        for name, row in rows.items():
            printer = Printer.load(name)
            for value in (*printer.ports.values(), f"`{printer.container('*')}`"):
                self.assertIn(str(value), row)

    def test_no_file_names_one_printers_containers(self):
        """A container, port or address written into the code would break every other printer."""
        all_of = [Printer.load(name) for name in names()]
        ports = "|".join(str(port) for p in all_of for port in p.ports.values())
        subnets = "|".join(re.escape(str(p.subnet.network_address).rsplit(".", 1)[0]) for p in all_of)
        fixed = re.compile(rf"gg-(?:{'|'.join(p.id for p in all_of)})-|\b(?:{ports})\b|{subnets}")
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
