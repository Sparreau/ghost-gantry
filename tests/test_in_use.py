"""Checks that a printer that's printing, or that another folder started, is never replaced silently.

    uv run --no-project --with pytest pytest tests/test_in_use.py

Needs no Docker: a fake one writes down what it's told.
"""

import datetime
import json
import socket
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))
import sim  # noqa: E402
import workshop  # noqa: E402
from printer import Printer  # noqa: E402

HERE, ELSEWHERE = ROOT / "host", ROOT.parent / "elsewhere" / "host"


class FakeDocker:
    """One printer's containers: started from `folder`, or none if that's None."""

    def __init__(self, folder: Path | None):
        self.folder, self.did = folder, []

    def __call__(self, *args: str, env=None, timeout=None) -> bytes:
        if args[0] == "ps":
            assert "label=com.docker.compose.project.working_dir" in args  # Not ones made by hand
            return b"gg-x-host\n" if self.folder else b""
        if args[0] == "inspect":
            at = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=30)
            state = {"StartedAt": f"{at:%Y-%m-%dT%H:%M:%S}.123456789Z"}
            label = {"com.docker.compose.project.working_dir": str(self.folder)}
            return json.dumps([{"Config": {"Labels": label}, "State": state}]).encode()
        self.did.append(next(a for a in args if a in ("build", "down", "up", "stop")))
        return b""


@pytest.fixture
def stack(monkeypatch):
    def make(folder: Path | None, state: str = "standby", klipper: str = "ready") -> sim.Stack:
        fake = FakeDocker(folder)
        monkeypatch.setattr(sim, "docker", fake)
        monkeypatch.setattr(sim, "build_simulator", lambda: None)  # test_simulator_build.py has it
        monkeypatch.setattr(workshop, "docker", fake)

        def call(self, method, path, body=None, kind="", timeout=30):
            if state == "slow":
                raise sim.TooSlow("no answer")
            if state == "gone":
                raise sim.ApiError("Klippy Host not connected (HTTP 503)")
            return {"status": {"webhooks": {"state": klipper},
                               "print_stats": {"state": state, "filename": "cube.gcode"}}}  # fmt: skip

        monkeypatch.setattr(sim.Moonraker, "call", call)
        made = sim.Stack(Printer.load("voron-24"))
        made.fake = fake
        return made

    return make


@pytest.mark.parametrize("folder, state, says", [
    (HERE, "printing", "is printing cube.gcode"),
    (HERE, "paused", "is paused while printing cube.gcode"),
    (HERE, "slow", "is too busy to say whether it's printing"),
    (ELSEWHERE, "standby", "is running"),
    (ELSEWHERE, "gone", "is unable to confirm whether it's printing"),
    (HERE, "gone", "is unable to confirm whether it's printing"),
    (HERE, "unknown", "is unable to confirm whether it's printing"),
    (ELSEWHERE, "printing", "is printing cube.gcode"),
])  # fmt: skip
def test_up_refuses_and_says_what_is_running(stack, folder, state, says):
    s = stack(folder, state)
    with pytest.raises(sim.InUse) as e:
        s.up(Path("."), "simd")
    text = str(e.value)
    assert text.startswith(f"SIM voron-24 {says}, started 30 minutes ago (")
    assert f" from {folder.parent}, " in text and "--replace" in text and "\n" not in text
    assert s.fake.did == [] and not s.replaced


@pytest.mark.parametrize("folder, state, klipper", [
    (None, "gone", ""), (HERE, "standby", "ready"), (HERE, "complete", "ready"),
    (HERE, "printing", "shutdown"),
])  # fmt: skip
def test_up_goes_ahead_when_nothing_is_lost(stack, folder, state, klipper):
    s = stack(folder, state, klipper)
    s.up(Path("."), "simd")
    assert s.fake.did == ["build", "down", "up"] and s.replaced


def test_replace_goes_ahead(stack):
    s = stack(ELSEWHERE, "printing")
    s.up(Path("."), "simd", replace=True)
    assert s.fake.did == ["build", "down", "up"]


def test_a_print_that_starts_during_the_build_is_safe_too(stack, monkeypatch):
    s = stack(HERE)
    jobs = iter(["", "printing cube.gcode"])
    monkeypatch.setattr(sim.Moonraker, "job", lambda self: next(jobs))
    with pytest.raises(sim.InUse):
        s.up(Path("."), "simd")
    assert s.fake.did == ["build"]


def test_stop_ours_leaves_another_folders_printer(stack):
    theirs = stack(ELSEWHERE)
    assert theirs.stop_ours() == [] and theirs.fake.did == []
    ours = stack(HERE)
    assert ours.stop_ours() and ours.fake.did == ["stop"]


def test_the_owners_stop_leaves_another_folders_printer(stack, monkeypatch, tmp_path, capsys):
    s = stack(ELSEWHERE)
    monkeypatch.setattr(workshop, "RECORD", tmp_path / "workshop.json")
    monkeypatch.setattr(workshop, "check_docker", lambda: None)
    workshop.record({"printers": ["voron-24"], "page": None})
    workshop.stop()
    assert s.fake.did == [] and "left running" in capsys.readouterr().out


def test_the_owners_start_does_not_end_a_print(stack, monkeypatch):
    s = stack(ELSEWHERE, "printing")
    monkeypatch.setattr(workshop, "why_not_usable", lambda *a: "without the simulator.")
    monkeypatch.setattr(workshop, "build_boards", lambda *_: pytest.fail("it went on"))
    started = {"printers": [], "page": None}
    with pytest.raises(sim.InUse):
        workshop.start_printer("voron-24", started)
    assert s.fake.did == [] and started["printers"] == []


def test_run_test_leaves_a_busy_printer_alone(stack, monkeypatch, capsys):
    monkeypatch.syspath_prepend(str(ROOT / "tests"))
    import run_test

    s = stack(ELSEWHERE, "printing")
    monkeypatch.setattr(run_test.sim, "docker", s.fake)
    monkeypatch.setattr(run_test.batch_check, "build", lambda p: pytest.fail("it went on"))
    monkeypatch.setattr(sys, "argv", ["run_test.py", "voron-24"])
    assert run_test.main() == 2
    assert s.fake.did == [] and "is printing cube.gcode" in capsys.readouterr().err


def test_a_slow_answer_is_told_from_none():
    """A timeout and a refused connection both leave the job unconfirmed."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        api = sim.Moonraker(f"http://127.0.0.1:{s.getsockname()[1]}")
        with pytest.raises(sim.TooSlow):
            api.call("GET", "/", timeout=0.3)
    with pytest.raises(sim.ApiError) as e:
        api.call("GET", "/", timeout=5)
    assert not isinstance(e.value, sim.TooSlow)
