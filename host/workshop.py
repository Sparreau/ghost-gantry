"""For work on the project: a simulated printer, and the page that shows it, straight from this folder.

    uv run --no-project python host/workshop.py start [voron-24 | ten-color | ...] [--replace]
    uv run --no-project python host/workshop.py stop

To just use it, start.cmd is simpler: it needs only Docker (compose.yaml). Both can run at once.

`start` uses what's already running and starts the rest. It writes down what it started, and `stop`
stops that and nothing else. A printer that can't be used as it is gets started again, but not while
it prints or if another folder started it, unless you add `--replace`.
"""

import argparse
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

import prepare
from printer import DEFAULT, ROOT, Printer, names
from sim import REPLACE, Moonraker, SimError, Stack, docker, run_script

WEB = ROOT / "web"
PORT = 28101
# In web/index.html. The page's title changes with the printer; this doesn't.
MARK = '<meta name="application-name" content="ghost-gantry">'
RECORD = ROOT / "local" / "run" / "workshop.json"
PAGE_LOG = ROOT / "local" / "run" / "page.log"
DETACHED = 0
if sys.platform == "win32":
    DETACHED = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP

NO_DOCKER = """Docker isn't running, and the simulated printers need it.

  1. Open "Docker Desktop" from the Start menu.
  2. Wait until it says "Engine running" at the bottom left. That can take a minute.
  3. Run this command again."""
NO_DOCKER_PROGRAM = """Docker isn't installed on this PC, and the simulated printers need it.
Install Docker Desktop from https://www.docker.com/products/docker-desktop, open it, and run this
command again."""


def say(text: str) -> None:
    print(text, flush=True)


# ---- What `start` started ----


def recorded() -> dict:
    try:
        return json.loads(RECORD.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"printers": [], "page": None}


def record(started: dict) -> None:
    RECORD.parent.mkdir(parents=True, exist_ok=True)
    RECORD.write_text(json.dumps(started, indent=2) + "\n", encoding="utf-8")


# ---- Docker and the printer ----


def check_docker() -> None:
    if not shutil.which("docker"):
        raise SimError(NO_DOCKER_PROGRAM)
    try:
        docker("version", "--format", "{{.Server.Version}}", timeout=20)
    except (SimError, subprocess.TimeoutExpired):
        raise SimError(NO_DOCKER) from None


def build_boards(printer: Printer, prepared: Path) -> None:
    """The boards' firmware, if it's missing. `Stack.up` builds the simulator itself."""
    # A design's build file is made while it's prepared
    out = ROOT / "firmware" / "out"
    build = prepared / "build.toml" if printer.design else printer.build_file()
    boards = tomllib.loads(build.read_text(encoding="utf-8"))["boards"]
    for firmware in sorted({board["firmware"] for board in boards.values()}):
        if not (out / f"{firmware}.so").exists():
            say(f"Building the firmware {firmware} (first time only, about a minute)...")
            run_script(out.parent / "build.sh", firmware.split("-", 1)[1])


def simulator_answers(port: int) -> bool:
    """Whether `simd` accepts a page's connection."""
    key = base64.b64encode(os.urandom(16)).decode()
    ask = (f"GET /state HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
           "Sec-WebSocket-Version: 13\r\n\r\n")  # fmt: skip
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=3) as s:
            s.sendall(ask.encode())
            return s.recv(64).startswith(b"HTTP/1.1 101")
    except OSError:
        return False


def models_missing(printer: Printer) -> bool:
    """Whether the page has no 3D models for it. The simulator doesn't need them."""
    name = printer.described["printer"]["structure"]
    structure = json.loads((ROOT / "catalog" / name / "structure.json").read_text(encoding="utf-8"))
    return not all((ROOT / "local" / "models" / f).exists() for f in structure["model"]["files"])


def show_differences(folder: Path) -> None:
    """Where the simulated config differs from the one in config/. `start` always shows this."""
    try:
        run = json.loads((folder / "run.json").read_text(encoding="utf-8"))
        text = prepare.report(run)
    except OSError:
        text = f"Its list of differences from the real config is gone: {folder}"
    say(f"\n{text}\n")


def why_not_usable(printer: Printer, moonraker: Moonraker) -> str:
    try:
        moonraker.wait_ready(60)  # It may only just have been started
    except SimError as e:
        return str(e)
    if not simulator_answers(printer.ports["simd"]):
        return "without the simulator."
    return ""


def start_printer(name: str, started: dict, replace: bool = False) -> Printer:
    printer = Printer.load(name)
    stack, moonraker = Stack(printer), Moonraker(printer.moonraker_url)
    if stack.running() and not replace:
        reason = why_not_usable(printer, moonraker)
        if not reason:
            say(f"{printer.sim_name} is already running.")
            show_differences(stack.prepared_folder())
            return printer
        stack.check_free()
        say(f"{printer.sim_name} is running, but {reason}\nStarting it again.")
    say(f"Starting {printer.sim_name}...")
    run = prepare.prepare(name)
    build_boards(printer, Path(run["folder"]))
    show_differences(Path(run["folder"]))
    if name not in started["printers"]:
        started["printers"].append(name)
        record(started)  # Before it's up, so `stop` cleans up after a start that failed halfway
    stack.up(Path(run["folder"]), "simd", replace)
    moonraker.wait_ready(180)
    wait(lambda: simulator_answers(printer.ports["simd"]), 30,
         f"{printer.sim_name}'s Klipper is ready, but the simulator doesn't answer pages")  # fmt: skip
    return printer


def wait(ready, seconds: float, otherwise: str) -> None:
    end = time.monotonic() + seconds
    while not ready():
        if time.monotonic() > end:
            raise SimError(f"{otherwise} after {seconds:.0f} s.")
        time.sleep(0.5)


# ---- The page ----


def page_state(port: int) -> str:
    """'ours', 'other' if another program has the port, or 'none'."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=10) as r:
            return "ours" if MARK in r.read(100_000).decode(errors="replace") else "other"
    except urllib.error.HTTPError:
        return "other"
    except OSError:
        pass
    try:
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
        return "other"
    except OSError:
        return "none"


def node(*args: str) -> list[str]:
    program = shutil.which("node")
    if not program:
        raise SimError("Node.js isn't installed on this PC. Install it from https://nodejs.org.")
    return [program, *args]


def install_packages() -> None:
    lock, installed = WEB / "package-lock.json", WEB / "node_modules" / ".package-lock.json"
    if installed.exists() and installed.stat().st_mtime >= lock.stat().st_mtime:
        return
    say("Installing the page's packages (first time only)...")
    npm = shutil.which("npm.cmd") or shutil.which("npm") or "npm"
    run = subprocess.run([npm, "ci", "--no-audit", "--no-fund"], cwd=WEB, capture_output=True,
                         stdin=subprocess.DEVNULL, text=True, errors="replace")  # fmt: skip
    if run.returncode:
        raise SimError("npm ci failed in web/:\n" + "\n".join(run.stderr.splitlines()[-10:]))
    os.utime(installed)  # npm keeps an older time on it


def start_page(port: int, started: dict) -> None:
    state = page_state(port)
    if state == "ours":
        say("The page is already running.")
        return
    if state == "other":
        raise SimError(f"Another program is using port {port}, which the page needs. Close it and "
                       "run this command again. To see which one it is, in PowerShell:\n"
                       f"  Get-Process -Id (Get-NetTCPConnection -LocalPort {port}).OwningProcess")  # fmt: skip
    install_packages()
    vite = str(WEB / "node_modules" / "vite" / "bin" / "vite.js")
    say("Starting the page...")
    build = subprocess.run(node(vite, "build"), cwd=WEB, capture_output=True,
                           stdin=subprocess.DEVNULL, text=True, errors="replace")  # fmt: skip
    serve = ["preview"]
    if build.returncode:
        say("The page couldn't be built, so it runs from its sources, which loads slower. Reason:\n"
            + "\n".join((build.stdout + build.stderr).strip().splitlines()[-8:]))  # fmt: skip
        serve = []
    PAGE_LOG.parent.mkdir(parents=True, exist_ok=True)
    with PAGE_LOG.open("wb") as log:
        page = subprocess.Popen(node(vite, *serve, "--port", str(port), "--strictPort"), cwd=WEB,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                creationflags=DETACHED)  # fmt: skip
    started["page"] = {"pid": page.pid, "command": vite}
    record(started)
    # The port was free, and vite gives up if it's taken: whatever answers there now is this page
    wait(lambda: page.poll() is not None or page_state(port) != "none", 60,
         f"The page doesn't answer (its log: {PAGE_LOG})")  # fmt: skip
    if page.poll() is not None:
        raise SimError(f"The page stopped right away. Its log: {PAGE_LOG}")


def stop_page(page: dict) -> bool:
    """End the page's process, if that number still belongs to it."""
    pid = page["pid"]
    if os.name == "nt":
        ask = f"(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine"
        found = subprocess.run(["powershell", "-NoProfile", "-Command", ask], capture_output=True,
                               stdin=subprocess.DEVNULL, text=True, errors="replace").stdout  # fmt: skip
    else:
        file = Path(f"/proc/{pid}/cmdline")
        if file.exists():
            found = file.read_text().replace("\0", " ")
        else:  # macOS has no /proc
            found = subprocess.run(["ps", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True,
                                   stdin=subprocess.DEVNULL, text=True, errors="replace").stdout  # fmt: skip
    if page["command"].lower() not in found.lower():
        return False
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    else:
        os.kill(pid, 15)
    return True


# ---- The two commands ----


def start(name: str, port: int, browser: bool, replace: bool) -> None:
    check_docker()
    started = recorded()
    printer = start_printer(name, started, replace)
    # After the containers: starting them makes a browser drop what it's loading
    start_page(port, started)
    url = f"http://127.0.0.1:{port}/?printer={name}"
    say(f"\n{printer.sim_name} is ready.\n  Page:     {url}\n  Mainsail: {printer.mainsail_url}\n"
        "To stop it: uv run --no-project python host/workshop.py stop")  # fmt: skip
    if models_missing(printer):
        say("\nThe page can't show this printer yet: it needs 3D models, made from CAD that the parts' makers\n"
            "publish. To get them, once, in this folder:\n"
            f"  uv run --no-project python tools/get_models.py {name}")  # fmt: skip
    if browser:
        webbrowser.open(url)


def stop() -> None:
    started = recorded()
    if not started["printers"] and not started["page"]:
        say("Nothing to stop: this hasn't started anything that's still running.")
        return
    if started["page"]:
        say("Stopped the page." if stop_page(started["page"]) else "The page had already stopped.")
        started["page"] = None
        record(started)
    if started["printers"]:
        try:
            check_docker()
        except SimError:
            # Not forgotten, in case Docker was only slow to answer
            say("Docker isn't running, so the simulated printers aren't either.")
            return
    for name in list(started["printers"]):
        printer = Printer.load(name)
        stack = Stack(printer)
        if stack.stop_ours():
            say(f"Stopped {printer.sim_name}.")
        elif stack.running():
            say(f"{printer.sim_name} was started again from another folder, so it's left running.")
        else:
            say(f"{printer.sim_name} had already stopped.")
        started["printers"].remove(name)
        record(started)
    RECORD.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    begin = commands.add_parser("start", help="start a printer and the page, and open the page")
    begin.add_argument("printer", nargs="?", default=DEFAULT, choices=names())
    begin.add_argument("--no-browser", action="store_true", help="don't open the page")
    begin.add_argument("--replace", action="store_true", help=REPLACE)
    begin.add_argument("--page-port", type=int, default=PORT, help=argparse.SUPPRESS)
    commands.add_parser("stop", help="stop what `start` started, and nothing else")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        if args.command == "start":
            start(args.printer, args.page_port, not args.no_browser, args.replace)
        else:
            stop()
    except (SimError, prepare.PrepareError) as e:
        print(f"\n{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
