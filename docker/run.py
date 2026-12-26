"""Runs one simulated printer of the app: the board program, Klipper and Moonraker, in one container.

The container is always there and this program with it. The printer itself is on or off, and stays that way
through a restart of the app. Off costs no processor time. That way nothing needs to control Docker.

Every start makes a new working copy of the printer's config, as docker/bake.py left it in the image. Only
the G-code files and "on or off" are kept.

    GET  /status    what it's doing, for the page
    GET  /health    for Docker: it's off, or ready to print
    POST /on /off /restart

Only the app's own inner network can reach this. Python 3.9, without anything added: this is the printer's
own Debian 11 image.
"""

import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
from fcntl import ioctl
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

NAME = os.environ["DW_PRINTER"]
KEPT = Path("/data/wanted")
PREPARED = Path("/srv/prepared") / NAME
DATA = Path("/home/dw/printer_data")
SCRATCH = DATA / "tmp"  # an upload is here until it's whole, so it can be as large as any G-code file
RUN = Path("/run/dw")
PORT = 28290
LONGEST_WAIT = 60


def inner_network() -> str:
    """The app's inner network, as Moonraker's `trusted_clients` wants it. Docker picks the addresses."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        # SIOCGIFADDR and SIOCGIFNETMASK
        address, mask = (
            struct.unpack("!I", ioctl(s, code, struct.pack("256s", b"eth0"))[20:24])[0] for code in (0x8915, 0x891B)
        )
    return f"{socket.inet_ntoa(struct.pack('!I', address & mask))}/{bin(mask).count('1')}"


def at_first() -> str:
    """Whether it's on until someone says otherwise: `[app]` in its host.toml, as docker/bake.py left it."""
    return json.loads((PREPARED / "app.json").read_text()).get("start", "off")


def moonraker(path: str) -> dict:
    with urllib.request.urlopen(f"http://127.0.0.1:7125{path}", timeout=2) as answer:
        return json.load(answer)["result"]


class Simulated:
    """The printer. `watch` does all the starting and stopping; the requests only say what's wanted."""

    def __init__(self) -> None:
        self.changed = threading.Event()
        self.again = False
        self.running: list = []
        self.started = None
        self.trouble = None
        self.over = False
        self.wanted = (KEPT.read_text().strip() if KEPT.exists() else at_first()) == "on"

    def want(self, on: bool, again: bool = False) -> None:
        self.wanted, self.again = on, self.again or again
        self.changed.set()
        try:
            part = KEPT.with_suffix(".part")
            part.write_text("on\n" if on else "off\n")
            part.replace(KEPT)
        except OSError as e:  # a full disk mustn't keep a printer from being turned off
            print(f"Can't save that SIM {NAME} is {'on' if on else 'off'}, so a restart of the app forgets it: {e}", flush=True)

    def answers(self) -> bool:
        try:
            return bool(self.running and moonraker("/server/info"))
        except (OSError, ValueError, HTTPException):
            return False

    def settled(self) -> bool:
        """Whether Klipper has started, or has said why it can't. Moonraker answers before it has finished
        connecting to Klipper, and loses a print that's started in that moment. Listing the temperature
        sensors is the last thing it does."""
        try:
            state = moonraker("/server/info")["klippy_state"] if self.running else None
            return state in ("error", "shutdown") or (state == "ready" and bool(moonraker("/server/temperature_store")))
        except (OSError, ValueError, KeyError, HTTPException):
            return False

    def status(self) -> dict:
        state = {"wanted": self.wanted, "answers": self.answers(), "started": self.started,
                 "text": self.trouble if self.wanted else None, "klipper": None, "print": None}  # fmt: skip
        if state["answers"]:
            try:
                state["klipper"] = moonraker("/server/info")["klippy_state"]
                found = moonraker("/printer/objects/query?print_stats=state,filename")
                state["print"] = found["status"]["print_stats"]
            except (OSError, ValueError, KeyError, HTTPException):
                pass  # Klipper is starting, or Moonraker is slow
        return state

    def clear(self) -> None:
        """What the last run left, and uploads that were cut off. The G-code files stay."""
        for old in (*RUN.iterdir(), *(p for p in DATA.iterdir() if p.name != "gcodes")):
            shutil.rmtree(old) if old.is_dir() and not old.is_symlink() else old.unlink(missing_ok=True)

    def start(self) -> None:
        self.clear()
        SCRATCH.mkdir()
        copy = SCRATCH / "prepared"
        shutil.copytree(PREPARED, copy)
        conf = copy / "config" / "moonraker.conf"
        conf.write_text(conf.read_text().replace("@TRUSTED@", inner_network()))
        # `simd` tells the page which printer it is by this folder's name
        build = SCRATCH / "printers" / NAME / "build.toml"
        build.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(copy / "build.toml", build)
        simd = ["/opt/simd/simd", "--firmware", "/srv/firmware", "--catalog", "/srv/catalog",
                "--parts", f"/srv/printers/{NAME}", str(build)]  # fmt: skip
        env = {**os.environ, "DW_PREPARED": str(copy), "TMPDIR": str(SCRATCH)}
        for what, command in ("the board program", simd), ("Klipper or Moonraker", ["entrypoint.sh"]):
            self.running.append((what, subprocess.Popen(command, start_new_session=True, env=env)))
        self.started = time.time()

    def stop(self) -> None:
        for sign, wait in ((signal.SIGTERM, 6), (signal.SIGKILL, 3)):
            for _, group in self.running:
                try:
                    os.killpg(group.pid, sign)
                except ProcessLookupError:
                    pass
            until = time.time() + wait
            for _, group in self.running:
                try:
                    group.wait(max(0.1, until - time.time()))
                except subprocess.TimeoutExpired:
                    pass
        self.running, self.started = [], None

    def watch(self) -> None:
        wait = 2
        while not self.over:
            self.changed.clear()
            if self.running and (self.again or not self.wanted):
                print(f"Stopping SIM {NAME}", flush=True)
                self.stop()
            self.again = False
            ended = next((what for what, p in self.running if p.poll() is not None), None)
            if ended:
                self.stop()
                self.trouble = f"{ended[0].upper()}{ended[1:]} stopped by itself. Trying again in {wait} seconds."
                print(self.trouble, flush=True)
                self.changed.wait(wait)
                wait = min(LONGEST_WAIT, wait * 2)
            elif self.running:
                if time.time() - self.started > 120:
                    wait = 2
                if self.trouble and time.time() - self.started > 20:
                    self.trouble = None
                self.changed.wait(1)
            elif not self.wanted:
                self.trouble = None
                self.changed.wait()
            else:
                try:
                    print(f"Starting SIM {NAME}", flush=True)
                    self.start()
                except Exception as e:  # a full disk, for one. Whatever it is, it goes on when that's over
                    self.stop()
                    why = "the disk is full" if shutil.disk_usage(DATA).free < 1 << 20 else e
                    self.trouble = f"It can't start: {why}. Trying again in {wait} seconds."
                    traceback.print_exc()
                    self.changed.wait(wait)
                    wait = min(LONGEST_WAIT, wait * 2)
        self.stop()


class Asked(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    printer: Simulated

    def say(self, code: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path == "/status":
            self.say(200, self.printer.status())
        elif self.path == "/health":
            well = not self.printer.wanted or self.printer.settled()
            self.say(200 if well else 503, {"ok": well, "text": self.printer.trouble})
        else:
            self.say(404, {"error": {"code": 404, "message": "There's nothing here."}})

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path not in ("/on", "/off", "/restart"):
            return self.say(404, {"error": {"code": 404, "message": "There's nothing here."}})
        self.printer.want(self.path != "/off", again=self.path == "/restart")
        self.say(202, {"wanted": self.printer.wanted})

    def log_message(self, *_) -> None:
        pass


def main() -> int:
    printer = Asked.printer = Simulated()

    def leave(*_) -> None:
        printer.over = True
        printer.changed.set()

    try:
        printer.clear()  # also if it stays off
    except OSError as e:
        print(f"Can't clear what the last run left: {e}", flush=True)
    signal.signal(signal.SIGTERM, leave)
    signal.signal(signal.SIGINT, leave)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Asked)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"SIM {NAME} is {'on' if printer.wanted else 'off'}", flush=True)
    printer.watch()
    return 0


if __name__ == "__main__":
    sys.exit(main())
