"""How a live run judges klippy.log and simd.log. Run: uv run --no-project python tests/test_log.py

The simd logs are from real runs of the simulator, named by the time they started.
"""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import run_test
from run_test import log_reasons, machine_reasons

UNREAD = """Write g-code response
Traceback (most recent call last):
  File "/opt/klipper/klippy/gcode.py", line 451, in _respond_raw
    os.write(self.fd, (msg+"\\n").encode())
BlockingIOError: [Errno 11] Resource temporarily unavailable
"""
OTHER = """Exception in callback
Traceback (most recent call last):
  File "/opt/klipper/klippy/reactor.py", line 101, in run
    x()
ValueError: something real
"""
STATS = "Stats 12.3: gcodein=0\n"

# A cube at 210 C with ASA loaded. It was once saved as passed.
GRINDING = """\
simd: SIM voron-24 is running
simd: Klipper left 6 bytes unread, as it does on (re)connecting
simd: 360 s simulated, 1.079 s behind real time | busy 29.0%, headroom 3.1x, waiting for Klipper 3.1% | 0 pauses: 0.0 ms working, 0.0 ms woken late, 0.0 ms for Klipper, longest ever 778.9 ms
simd: at 386.710 s the extruder is grinding the filament
simd: 420 s simulated, 1.079 s behind real time | busy 25.8%, headroom 3.7x, waiting for Klipper 1.5% | 0 pauses: 0.0 ms working, 0.0 ms woken late, 0.0 ms for Klipper, longest ever 778.9 ms
"""
GRINDS = "simd: at 386.710 s the extruder is grinding the filament"
FINE = GRINDING.replace(GRINDS + "\n", "")
# Steps before a driver was on. Also saved as passed.
STEPS = """\
simd: SIM voron-24 is running
simd: at 5.146 s stepper_x got steps while its driver was off
simd: at 5.146 s stepper_y got steps while its driver was off
simd: at 354.220 s extruder got steps while its driver was off
simd: at 354.909 s the extruder is grinding the filament
"""
# `crashed_toolhead` was switched on for the next fast move.
CRASH = """\
simd: SIM voron-24 is running
simd: Klipper left 6 bytes unread, as it does on (re)connecting
simd: at 12.772 s the toolhead ran into something along y
simd: at 12.795 s stepper_x lost steps
simd: at 12.795 s stepper_y lost steps
"""
BUSY = "simd: Klipper has been busy for 5s; time waits for it\n"
DONE = "simd: Klipper is done, after 7 s\n"


class Log(unittest.TestCase):
    def test_unread_port_is_harmless_once(self):
        self.assertEqual(log_reasons(STATS + UNREAD + STATS), [])
        self.assertEqual(len(log_reasons(UNREAD + STATS + UNREAD)), 1)

    def test_other_tracebacks_still_fail(self):
        self.assertTrue(log_reasons(OTHER))
        self.assertTrue(log_reasons(UNREAD + OTHER))
        self.assertTrue(log_reasons(OTHER + UNREAD))

    def test_failures_still_fail(self):
        for line in ("Timer too close", "Lost communication with MCU 'EBBCan'",
                     "MCU 'mcu' shutdown: ADC out of range", "No trigger on z after full movement"):  # fmt: skip
            self.assertTrue(log_reasons(UNREAD + line + "\n"), line)


class Machine(unittest.TestCase):
    """What the simulated printer itself says went wrong fails a run, whatever Klipper thinks."""

    def test_a_healthy_run_passes(self):
        self.assertEqual(machine_reasons(FINE), [])
        others = ("simd: line types: 9 beads lie on a line of the file, 2 got the type at their place in it, "
                  "1 are purge, 0 unknown; 0 jumps", "simd: lost a page: WebSocket protocol error: "
                  "Sending after closing is not allowed")  # fmt: skip
        self.assertEqual(machine_reasons(FINE + "\n".join(others)), [])

    def test_what_the_machine_reports_fails_it(self):
        self.assertEqual(machine_reasons(GRINDING), [GRINDS])
        self.assertEqual(len(machine_reasons(STEPS)), 4)
        bed = "simd: at 3.000 s the nozzle was driven into the bed"
        self.assertEqual(machine_reasons(FINE + bed), [bed])

    def test_the_same_event_is_named_once_and_counted(self):
        again = GRINDS.replace("386.710", "401.300")
        self.assertEqual(machine_reasons(f"{GRINDING}{again}\n{again}\n"), [f"{GRINDS} (3 times)"])

    def test_a_hang_fails_it(self):
        self.assertEqual(machine_reasons(FINE + BUSY + DONE), [])
        for log in (FINE + BUSY, FINE + BUSY + DONE + BUSY):
            [reason] = machine_reasons(log)
            self.assertIn("a hang", reason)

    def test_anything_unknown_fails_it(self):
        for line in ("ebb: the firmware stopped: a shutdown while starting",
                     "simd: Klipper has stopped, so time goes on without it",
                     "thread 'main' panicked at core/simd/src/main.rs:12:5:"):  # fmt: skip
            self.assertEqual(machine_reasons(FINE + line), [line])
        self.assertEqual(machine_reasons(""), ["simd never said that it's running"])

    def test_events_can_be_expected(self):
        self.assertEqual(len(machine_reasons(CRASH)), 3)
        self.assertEqual(machine_reasons(CRASH, ["ran into something", "lost steps"]), [])
        # Only those
        self.assertEqual(len(machine_reasons(CRASH, ["ran into something"])), 2)
        self.assertEqual(machine_reasons(CRASH + GRINDS, ["ran into something", "lost steps"]), [GRINDS])
        # And they must come
        [reason] = machine_reasons(FINE, ["ran into something"])
        self.assertIn("never reported it: ran into something", reason)

    def judge(self, simd: str, expected: list[str], klippy: str = STATS) -> run_test.Run:
        stack = SimpleNamespace(printer=SimpleNamespace(container=lambda what: what),
                                files=lambda folder: {"klippy.log": klippy.encode()})  # fmt: skip
        run = run_test.Run()
        with (tempfile.TemporaryDirectory() as folder, mock.patch("builtins.print"),
              mock.patch.object(run_test.sim, "container_output", lambda name: simd.encode())):  # fmt: skip
            run_test.read_logs(run, stack, Path(folder), expected)
            self.assertEqual((Path(folder) / "simd.log").read_bytes(), simd.encode())
        return run

    def test_the_result_has_the_sentence(self):
        self.assertFalse(self.judge(FINE, []).failed)
        run = self.judge(GRINDING, [])
        self.assertTrue(run.failed)
        self.assertEqual([s["result"] for s in run.steps], ["PASS", "FAIL"])
        self.assertIn(GRINDS, run.steps[-1]["detail"])
        self.assertFalse(self.judge(GRINDING, ["grinding"]).failed)
        # Klipper's reasons don't hide the machine's, nor the other way round
        both = self.judge(GRINDING, [], "Timer too close\n")
        self.assertEqual([s["result"] for s in both.steps], ["FAIL", "FAIL"])
        self.assertTrue(self.judge(FINE, [], "Timer too close\n").failed)


if __name__ == "__main__":
    unittest.main()
