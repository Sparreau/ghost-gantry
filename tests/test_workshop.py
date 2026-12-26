"""Checks the parts of host/workshop.py that need no Docker. Takes a few seconds.

    uv run --no-project --with pytest pytest tests/test_workshop.py
"""

import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "host"))
import sim  # noqa: E402
import workshop  # noqa: E402
from printer import Printer  # noqa: E402
from sim import SimError  # noqa: E402


@pytest.fixture
def serve():
    servers = []

    def run(status: int, body: str) -> int:
        class Answer(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(status)
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Answer)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        servers.append(server)
        return server.server_port

    yield run
    for server in servers:
        server.shutdown()
        server.server_close()


def free_port() -> int:
    server = HTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
    server.server_close()
    return server.server_port


@pytest.mark.skipif(sys.platform != "win32", reason="only Windows has two of them")
def test_gits_bash_is_found_from_powershell_and_from_git_bash(monkeypatch, tmp_path):
    for file in ("cmd/git.exe", "mingw64/bin/git.exe", "bin/bash.exe"):
        (tmp_path / file).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / file).touch()
    for git in ("cmd/git.exe", "mingw64/bin/git.exe"):
        monkeypatch.setattr(workshop.shutil, "which", lambda name: str(tmp_path / git))
        assert sim.find_bash() == str(tmp_path / "bin" / "bash.exe")
    monkeypatch.setattr(workshop.shutil, "which", lambda name: None)
    with pytest.raises(SimError, match="Git for Windows"):
        sim.find_bash()


def test_only_our_page_is_reused(serve):
    assert workshop.page_state(serve(200, f"<head>{workshop.MARK}</head>")) == "ours"
    assert workshop.page_state(serve(200, "<title>SIM ten-color</title>")) == "other"
    assert workshop.page_state(serve(404, "")) == "other"
    assert workshop.page_state(free_port()) == "none"


def test_a_taken_port_is_explained_and_nothing_starts(serve, monkeypatch):
    monkeypatch.setattr(workshop, "install_packages", lambda: pytest.fail("it went on"))
    port, started = serve(200, "someone else"), {"printers": [], "page": None}
    with pytest.raises(SimError, match=f"Another program is using port {port}"):
        workshop.start_page(port, started)
    assert started["page"] is None


def test_a_web_server_is_no_simulator(serve):
    assert not workshop.simulator_answers(serve(200, ""))
    assert not workshop.simulator_answers(free_port())


@pytest.mark.parametrize("found, words", [(None, "isn't installed"), ("docker", "Docker Desktop")])
def test_docker_not_running_says_what_to_do(monkeypatch, found, words):
    def no_answer(*args, **kwargs):
        raise SimError("error during connect: open //./pipe/dockerDesktopLinuxEngine")

    monkeypatch.setattr(workshop.shutil, "which", lambda name: found)
    monkeypatch.setattr(workshop, "docker", no_answer)
    with pytest.raises(SimError, match=words) as e:
        workshop.check_docker()
    assert "pipe" not in str(e.value)


MAIN = ("firmware/build.sh", "stm32f446xx")
V24 = [MAIN, ("firmware/build.sh", "stm32g0b1xx")]
TEN = [MAIN, ("firmware/build.sh", "stm32g0b1xx-slb")]


@pytest.mark.parametrize(("name", "scripts"), [("voron-24", V24), ("ten-color", TEN)])
def test_missing_firmware_is_built(monkeypatch, tmp_path, name, scripts):
    printer, ran = Printer.load(name), []
    # A design has no build file in printers/: it's made while the printer is prepared
    (tmp_path / "build.toml").write_text("""
[boards.mcu]
firmware = "v0.14.0-stm32f446xx"
[boards.unit0_gate0]
firmware = "v0.14.0-stm32g0b1xx-slb"
[boards.unit0_gate1]
firmware = "v0.14.0-stm32g0b1xx-slb"
""", encoding="utf-8")  # fmt: skip
    monkeypatch.setattr(workshop, "ROOT", tmp_path)
    monkeypatch.setattr(workshop, "run_script", lambda script, *args: ran.append((script, *args)))
    workshop.build_boards(printer, tmp_path)
    assert [(script.relative_to(tmp_path).as_posix(), *args) for script, *args in ran] == scripts
    assert all((workshop.prepare.ROOT / script).exists() for script, *_ in scripts)


def test_stop_only_ends_the_page_it_started():
    other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "me"])
    try:
        # Windows gives numbers out again: this one now belongs to another program
        assert not workshop.stop_page({"pid": other.pid, "command": r"C:\web\vite.js"})
        assert other.poll() is None
        assert workshop.stop_page({"pid": other.pid, "command": "time.sleep(60)"})
        other.wait(10)
    finally:
        other.kill()


@pytest.fixture
def record(monkeypatch, tmp_path):
    monkeypatch.setattr(workshop, "RECORD", tmp_path / "workshop.json")
    return workshop.recorded


class FakeStack:
    up_before = True
    calls: list[str] = []

    def __init__(self, printer):
        self.name = printer.name

    def running(self):
        return ["gg-x-host"] if self.up_before else []

    def prepared_folder(self):
        return Path("running")

    def up(self, prepared, board, replace):
        self.calls.append(f"up {self.name}")

    def stop_ours(self):
        self.calls.append(f"stop {self.name}")
        return ["gg-x-host"]


def test_stop_leaves_a_printer_that_was_already_running(monkeypatch, record):
    FakeStack.calls = []
    monkeypatch.setattr(workshop, "Stack", FakeStack)
    monkeypatch.setattr(workshop, "check_docker", lambda: None)
    monkeypatch.setattr(workshop, "simulator_answers", lambda port: True)
    monkeypatch.setattr(workshop, "build_boards", lambda printer, prepared: None)
    monkeypatch.setattr(workshop.prepare, "prepare", lambda name: {"folder": "made"})
    shown = []
    monkeypatch.setattr(workshop, "show_differences", lambda folder: shown.append(str(folder)))
    monkeypatch.setattr(workshop.Moonraker, "wait_ready", lambda self, timeout: None)
    monkeypatch.setattr(FakeStack, "up_before", True)
    workshop.start_printer("ten-color", record())
    monkeypatch.setattr(FakeStack, "up_before", False)
    workshop.start_printer("voron-24", record())
    assert record() == {"printers": ["voron-24"], "page": None}
    assert shown == ["running", "made"]  # Both, whether it was already running or not
    workshop.stop()
    assert FakeStack.calls == ["up voron-24", "stop voron-24"]
    assert not workshop.RECORD.exists()


def test_stop_forgets_nothing_while_docker_is_away(monkeypatch, record):
    def away():
        raise SimError("away")

    monkeypatch.setattr(workshop, "check_docker", away)
    workshop.record({"printers": ["ten-color"], "page": None})
    workshop.stop()
    assert record()["printers"] == ["ten-color"]


def test_stop_without_a_start_stops_nothing(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(workshop, "RECORD", tmp_path / "workshop.json")
    monkeypatch.setattr(workshop, "docker", lambda *a, **k: pytest.fail("it asked Docker"))
    workshop.stop()
    assert "Nothing to stop" in capsys.readouterr().out
