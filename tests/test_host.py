"""Test the host side on its own: Klipper, Moonraker, Mainsail and OrcaSlicer's uploads.

    uv run --no-project python tests/test_host.py voron-24 [--replace] [test names]

Needs Docker, not `simd`: Klipper built as a Linux process stands in for the board, with a tiny
config that has no motors. Run it once for each printer. Homing, leveling and printing need `simd`: `run_test.py`
tests those. If the printer is printing or paused, or was started from another folder, nothing runs
without `--replace`.
"""

import json
import subprocess
import sys
import time
import unittest
import urllib.request

import batch_check
import run_test
from batch_check import ROOT

import prepare
import sim
from printer import DEFAULT, Printer, names

# Which printer's stack to test: the first argument, if it's a printer.
PRINTER = Printer.load(sys.argv.pop(1) if sys.argv[1:2] and sys.argv[1] in names() else DEFAULT)
REPLACE = "--replace" in sys.argv
if REPLACE:
    sys.argv.remove("--replace")
STACK = sim.Stack(PRINTER)
TINY = ROOT / "local" / "run" / f"{PRINTER.name}-tiny"
REAL = ROOT / "local" / "run" / PRINTER.name
GOOD = b"M117 hello\nG4 P500\nM117 done\n"


def api_of() -> sim.Moonraker:
    return sim.Moonraker(PRINTER.moonraker_url)


def start_tiny() -> None:
    config = {"printer.cfg": (ROOT / "tests" / "tiny" / "printer.cfg").read_bytes()}
    prepare.write(TINY, PRINTER, config, config, sim_name="SIM tiny")
    STACK.up(TINY, "tiny", replace=True)  # Only its own, after the check at the start
    api_of().wait_ready(60)


def curl(*args: str) -> tuple[int, dict]:
    """Real curl, as a second opinion on the requests OrcaSlicer makes."""
    run = subprocess.run(["curl", "-s", "-w", "\n%{http_code}", *args], capture_output=True,
                         text=True, check=True)  # fmt: skip
    body, _, code = run.stdout.rpartition("\n")
    return int(code), json.loads(body)


class Stack(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        start_tiny()
        cls.api = api_of()

    def test_versions(self):
        klipper = self.api.call("GET", "/printer/info")["software_version"]
        server = self.api.call("GET", "/server/info")
        self.assertEqual(klipper, PRINTER.klipper["version"])
        self.assertEqual(server["moonraker_version"], PRINTER.moonraker["version"])
        self.assertEqual(server["warnings"], [])
        self.assertEqual(server["failed_components"], [])
        python = sim.docker("exec", STACK.host, "python3", "--version").decode()
        self.assertTrue(python.startswith("Python 3.9."), python)

    def test_only_this_pc(self):
        ports = sim.docker("ps", "--filter", f"label=com.docker.compose.project={PRINTER.project}",
                           "--format", "{{.Ports}}").decode().split()  # fmt: skip
        self.assertEqual(sorted(ports),
                         sorted([f"127.0.0.1:{PRINTER.ports['moonraker']}->7125/tcp",
                                 f"127.0.0.1:{PRINTER.ports['mainsail']}->80/tcp"]))  # fmt: skip
        trusted = self.api.call("GET", "/server/config")["config"]["authorization"]
        self.assertEqual(trusted["trusted_clients"], ["127.0.0.1", PRINTER.address("gateway")])
        # Another container on the simulator's network is refused.
        code = sim.docker("run", "--rm", "--network", PRINTER.project, "--entrypoint", "curl",
                          STACK.host, "-s", "-o", "/dev/null", "-w", "%{http_code}",
                          f"http://{PRINTER.address('net')}:7125/printer/info").decode()  # fmt: skip
        self.assertEqual(code, "401")
        self.assertNotIn("update_manager", self.api.call("GET", "/server/info")["components"])

    def test_looks_simulated(self):
        settings = self.api.call("GET", "/server/database/item?namespace=mainsail")["value"]
        self.assertEqual(settings["general"]["printername"], "SIM tiny")
        self.assertEqual(settings["uiSettings"]["primary"], PRINTER.theme["color"])
        self.assertEqual(self.api.call("GET", "/printer/info")["hostname"], f"SIM-{PRINTER.name}")
        with urllib.request.urlopen(
            f"{PRINTER.mainsail_url}/server/files/config/.theme/custom.css"
        ) as r:
            css = r.read().decode()
        self.assertIn("SIMULATOR", css)
        self.assertIn(f"--sim-color: {PRINTER.theme['color']};", css)
        with urllib.request.urlopen(PRINTER.mainsail_url) as r:
            self.assertIn(b"<title>Mainsail</title>", r.read())

    def test_orca_requests(self):
        job = TINY / "orca.gcode"
        job.write_bytes(GOOD)
        # Both addresses: Moonraker itself, and through Mainsail as on the real printer.
        for base in (PRINTER.moonraker_url, PRINTER.mainsail_url):
            with self.subTest(base):
                code, version = curl(f"{base}/api/version")
                self.assertEqual(code, 200)
                self.assertTrue(version["text"].startswith("OctoPrint"), version)
                self.assertIn("api", version)
                code, reply = curl(f"{base}/api/files/local", "-F", "print=false", "-F", "path=",
                                   "-F", f"file=@{job};filename=only upload.gcode")  # fmt: skip
                self.assertEqual((code, reply["print_started"]), (201, False))
                run_test.print_file(sim.Moonraker(base), "orca.gcode", GOOD, 30)

    def test_failures_are_failures(self):
        bad = {
            "a G-code error": b"RESTORE_GCODE_STATE NAME=nosuch\n",
            "canceled part way": b"G4 P500\nCANCEL_PRINT\nG4 P2000\n",
            "paused and never resumed": b"G4 P500\nPAUSE\nG4 P2000\n",
        }
        for name, gcode in bad.items():
            with self.subTest(name):
                with self.assertRaises(run_test.Failed) as caught:
                    run_test.print_file(self.api, "bad.gcode", gcode, 30)
                print(f"      {name}: {caught.exception}")
            self.api.gcode("CANCEL_PRINT", 30)
            time.sleep(1)  # Moonraker hears of it up to half a second later, and refuses until then
        with self.assertRaisesRegex(run_test.Failed, "not finished"):
            run_test.print_file(self.api, "slow.gcode", b"G4 P9000\n" * 3, 2)
        self.api.gcode("CANCEL_PRINT", 60)

    def test_no_container_has_extra_rights(self):
        for what in ("net", "host", "mainsail"):
            rights = "{{.HostConfig.Privileged}} {{.HostConfig.CapAdd}} {{.HostConfig.Devices}}"
            out = sim.docker("inspect", "--format", rights, PRINTER.container(what))
            self.assertEqual(out.decode().strip(), "false [] []", what)


class SaveConfig(unittest.TestCase):
    def test_saves_only_to_the_working_copy(self):
        start_tiny()
        api = api_of()
        before = prepare.read_tree(TINY)
        self.assertEqual(STACK.saved(TINY), ("", []))
        api.gcode("SET_SKEW XY=141.4,141.6,100", 30)
        api.gcode("SKEW_PROFILE SAVE=second", 30)
        try:
            api.gcode("SAVE_CONFIG", 30)
        except sim.ApiError:
            pass  # Klipper restarts, so the request may not get an answer.
        time.sleep(3)
        api.wait_ready(60)
        self.assertIn("skew_correction second", api.objects("configfile")["configfile"]["config"])

        STACK.stop()  # It can still be read afterwards.
        changes, backups = STACK.saved(STACK.prepared_folder())
        self.assertIn("+#*# [skew_correction second]", changes)
        self.assertEqual(len(backups), 1)
        self.assertEqual(prepare.read_tree(TINY), before)

        start_tiny()
        self.assertEqual(STACK.saved(TINY), ("", []))
        self.assertNotIn("skew_correction second",
                         api.objects("configfile")["configfile"]["config"])  # fmt: skip


class Logs(unittest.TestCase):
    def log(self) -> str:
        return STACK.files(f"{sim.DATA}/logs/klippy.log")["klippy.log"].decode()

    def test_good_print_then_lost_board(self):
        start_tiny()
        api = api_of()
        run_test.print_file(api, "good.gcode", GOOD, 30)
        self.assertEqual(run_test.log_reasons(self.log()), [])

        # What a crash of `simd` looks like from here.
        api.upload("long.gcode", b"G4 P4000\n" * 10, start=True)
        sim.docker("kill", PRINTER.container("board"))
        with self.assertRaises(sim.SimError) as caught:
            time.sleep(10)
            api.wait_ready(5)
        print(f"      board killed: {str(caught.exception).splitlines()[0]}")
        self.assertTrue(any("Lost communication" in r for r in run_test.log_reasons(self.log())))


class RealConfigWithoutBoards(unittest.TestCase):
    """The printer's real config on the live host. With no boards it can only get as far as connecting."""

    def first_error(self, prepared) -> tuple[str, str]:
        STACK.up(prepared, "tiny", replace=True)
        end = time.monotonic() + 40
        while time.monotonic() < end:
            state, message = api_of().state()
            if state == "error":
                return state, message
            log = sim.docker("exec", STACK.host, "cat", f"{sim.DATA}/logs/klippy.log")
            if any(f"mcu '{name}': Starting CAN connect".encode() in log for name in PRINTER.boards(
                    prepared / "build.toml" if PRINTER.design else PRINTER.build_file())):
                return "connecting", ""
            time.sleep(1)
        self.fail("Klipper neither failed nor started connecting")

    def test_each_override_is_needed(self):
        if not (prepare.folder(PRINTER.name) / "overrides.cfg").exists():
            self.skipTest(f"printers/{PRINTER.name} has no overrides.cfg")
        prepare.prepare(PRINTER.name)
        printer = REAL / "config" / "printer.cfg"
        real = (REAL / "real" / "printer.cfg").read_bytes()
        printer.write_bytes(real)
        state, message = self.first_error(REAL)
        print(f"      without overrides: {message.splitlines()[0]}")
        self.assertIn("Unable to open temperature file", message)

    def test_connects_with_overrides(self):
        prepare.prepare(PRINTER.name)
        self.assertEqual(self.first_error(REAL)[0], "connecting")


def setUpModule():
    if __name__ != "__main__":  # Someone may be looking at the printer these tests would replace
        raise unittest.SkipTest(f"it would replace SIM {PRINTER.name}, so run it by itself")
    try:
        STACK.check_free(REPLACE)
    except sim.SimError as e:
        sys.exit(str(e))


def tearDownModule():
    STACK.stop_ours()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    unittest.main(verbosity=2)
