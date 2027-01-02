"""Tests of quick look's Python that need no Docker: names for results, and the Klipper add-on's
count of where in the file it is.

    uv run --no-project python tests/test_quicklook.py
"""

import io
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "firmware" / "quicklook")]

import dw_quicklook  # noqa: E402
import quicklook  # noqa: E402
import shared  # noqa: E402


class Names(unittest.TestCase):
    def name(self, file_name: str) -> str:
        return quicklook.clean_name(file_name, "0123456789abcdef")

    def test_a_plain_name_stays(self):
        self.assertEqual(self.name("bracket_v2-0.2mm.gcode"), "bracket_v2-0_2mm-01234567")
        self.assertEqual(self.name("bracket_v2.gcode"), "bracket_v2")
        self.assertEqual(self.name("BRACKET.GCO"), "BRACKET")

    def test_nothing_gets_out_of_the_folder(self):
        for bad in ("../../x.gcode", "..\\x.gcode", "C:x", "/etc/passwd", ".gcode", "", "a\0b", "a%2e%2e",
                    "...", "\u202egnp.gcode", "a" * 500 + ".gcode", "a/b?c#d", " .part"):  # fmt: skip
            self.assertRegex(self.name(bad), r"^[A-Za-z0-9][A-Za-z0-9_-]{0,90}$", bad)

    def test_windows_own_names_are_changed(self):
        self.assertEqual(self.name("nul.gcode"), "nul-01234567")
        self.assertEqual(self.name("COM1.gcode"), "COM1-01234567")

    def test_names_that_clean_up_alike_stay_apart(self):
        self.assertNotEqual(quicklook.clean_name("a b.gcode", "1" * 64), quicklook.clean_name("a+b.gcode", "2" * 64))


class Machine(unittest.TestCase):
    def test_the_page_s_server_gets_the_same_number(self):
        """web/mock/quicklook-server.test.mts has the same files and the same answer."""
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            (folder / "config").mkdir()
            for file, text in {"build.toml": b"a = 1\r\nb = 2\n", "config/printer.cfg": b"[mcu]\n", "config/B.cfg": b"",
                               "host.toml": b"left out"}.items():  # fmt: skip
                (folder / file).write_bytes(text)
            self.assertEqual(shared.machine_sha256(folder), "5d52161789ae0fa7dcc165747d21f9837e029fae25707d8730d1da2ae7195d7f")
            before = shared.machine_sha256(folder)
            (folder / "config").rename(folder / "elsewhere")
            self.assertEqual(shared.machine_sha256(folder, folder / "elsewhere"), before)


class Index(unittest.TestCase):
    def test_it_lists_results_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            header = json.dumps({"t": 12.5, "beads": {"count": 3}, "made": {"commit": "ab"}}).encode()
            (folder / "a.dwql").write_bytes(b"DWQUICK1" + struct.pack("<I", len(header)) + header)
            (folder / "b.dwql").write_bytes(b"something else")
            quicklook.write_index(folder, making="c")
            index = json.loads((folder / "index.json").read_text())
            self.assertEqual(index["making"], "c")
            self.assertEqual([r["name"] for r in index["results"]], ["a"])
            self.assertEqual(index["results"][0]["t"], 12.5)


class Toolhead:
    """Says that everything happens at once, a second later each time."""

    t = 0.0

    def register_lookahead_callback(self, callback):
        self.t += 1
        callback(self.t)

    def get_last_move_time(self):
        return self.t

    def dwell(self, seconds):
        self.t += seconds

    def wait_moves(self):
        pass


class GCode:
    def __init__(self):
        self.ran = []

    def _process_commands(self, lines, need_ack=True):
        for line in lines:
            self.ran.append(line)
            if "X999" in line:
                self._respond_error("Move out of range\n")

    def _respond_error(self, message):
        self.ran.append(message)


class WhereInTheFile(unittest.TestCase):
    def setUp(self):
        self.look = dw_quicklook.QuickLook.__new__(dw_quicklook.QuickLook)
        self.look.gcode, self.look.toolhead, self.look.position = GCode(), Toolhead(), 0
        self.look.out, self.look.stopped = io.StringIO(), False
        self.notes = []
        self.look.note = lambda *what: self.notes.append(list(what))
        self.look.watch_file()

    def test_positions_are_the_files_own(self):
        body = [f"G1 X{i} E0.1 ; move {i}" for i in range(100)]
        lines = ["G28", ";LAYER_CHANGE", ";Z:0.2", *body, ";LAYER_CHANGE", "G1 Z0.4", ""]
        text = "\n".join(lines)
        # As Klipper reads it: whatever is whole of every 4096 bytes
        pending = ""
        for i in range(0, len(text), 333):
            *whole, pending = (pending + text[i : i + 333]).split("\n")
            self.look.gcode._process_commands(whole)
        self.assertEqual(self.look.gcode.ran, lines[:-1])
        layers = [n[2] for n in self.notes if n[0] == "layer"]
        starts = [i for i in range(len(text)) if text.startswith(";LAYER_CHANGE", i)]
        self.assertEqual(layers, starts)
        files = [n[2] for n in self.notes if n[0] == "file"]
        self.assertEqual((files, files[-1]), (sorted(files), len(text)))
        self.assertTrue(all(b - a < 41 * 30 for a, b in zip(files, files[1:])))

    def test_a_macros_lines_arent_the_files(self):
        self.look.gcode._process_commands([";LAYER_CHANGE", "G1 X1"], need_ack=False)
        self.assertEqual((self.look.position, self.notes), (0, []))

    def test_the_first_refused_command_ends_the_print(self):
        self.look.gcode._process_commands(["G1 X1", "G1 X999", "G1 X9999"])
        self.assertEqual(self.notes[0], ["refused", 0.0, 6, "Move out of range"])
        self.assertEqual(self.notes[1], ["end", 0.0])
        self.assertEqual(sum(n[0] == "refused" for n in self.notes), 1)
        self.assertEqual((self.look.gcode.gcode_handlers, self.look.gcode.cmd_default(None)), ({}, None))


def test_damaged_preview_does_not_hide_good_results(tmp_path):
    import json
    import struct
    header = json.dumps({"beads": {"count": 1}}).encode()
    (tmp_path / "cube.dwql").write_bytes(b"DWQUICK1" + struct.pack("<I", len(header)) + header)
    (tmp_path / "partial.dwql").write_bytes(b"DWQUICK1")
    assert shared.result_name(tmp_path, "cube") == "cube-2"
    shared.write_index(tmp_path, making="cube-2")
    index = json.loads((tmp_path / "index.json").read_text())
    assert index["making"] == "cube-2"
    assert [x["name"] for x in index["results"]] == ["cube"]


if __name__ == "__main__":
    unittest.main()
