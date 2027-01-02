"""Start, stop and inspect a simulated printer. Several can run at once.

    uv run --no-project python host/sim.py up voron-24 [--board simd] [--replace]
    uv run --no-project python host/sim.py saved voron-24    # what SAVE_CONFIG or Mainsail changed
    uv run --no-project python host/sim.py stop voron-24

With no name, each command means voron-24. `up` always starts from a fresh copy of the config, so
anything saved in the last run is gone. If the printer is printing or paused, or was started from
another folder, `up` changes nothing without `--replace`. It builds the simulator first, so what runs
is always today's code. `stop` keeps the containers, so `saved` still works until the next `up`.
"""

import argparse
import datetime
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import prepare
from printer import DEFAULT, ROOT, Printer, names, simulator

DATA = "/home/dw/printer_data"
BOARDS = ("simd", "tiny")
REPLACE = "go ahead even if it's printing or paused, or was started from another folder"


class SimError(Exception):
    pass


class InUse(SimError):
    """Starting this printer would end something that's still going on."""


def docker(*args: str, env: dict | None = None, timeout: float | None = None) -> bytes:
    run = subprocess.run(["docker", *args], capture_output=True, stdin=subprocess.DEVNULL,
                         env=os.environ | (env or {}), timeout=timeout)  # fmt: skip
    if run.returncode:
        # Compose reports progress on the same stream; the reason is in the last lines.
        lines = run.stderr.decode(errors="replace").strip().splitlines()
        raise SimError("\n".join(line.strip() for line in lines[-4:]))
    return run.stdout


def find_bash() -> str:
    """Git's bash: Windows' own `bash` is Linux."""
    if os.name != "nt":
        return "bash"
    # `git` is Git\cmd\git.exe in PowerShell, and Git\mingw64\bin\git.exe in Git Bash
    for folder in Path(shutil.which("git") or "git").parents:
        if (folder / "bin" / "bash.exe").exists():
            return str(folder / "bin" / "bash.exe")
    raise SimError("Git for Windows isn't installed, and building the simulator needs its bash. "
                   "Install it from https://git-scm.com.")  # fmt: skip


def run_script(script: Path, *args: str) -> None:
    """Run one of the repo's shell scripts."""
    run = subprocess.run([find_bash(), str(script), *args], stdin=subprocess.DEVNULL,
                         capture_output=True, text=True, errors="replace")  # fmt: skip
    if run.returncode:
        lines = (run.stdout + run.stderr).strip().splitlines()
        raise SimError(f"{script.name} failed:\n" + "\n".join(lines[-15:]))


def build_simulator() -> None:
    """Make sure the `simd` that's about to start is built from the code as it is now."""
    tree, volume = simulator()
    if same_folder(tree, ROOT) and volume == f"gg-target-{ROOT.name}":
        print("Building the simulator (minutes the first time, then seconds)...", flush=True)
        run_script(ROOT / "tools" / "rust.sh", "cargo", "build", "--release", "-p", "simd")
        return
    # Another worktree's: someone may be in the middle of a change there, so don't build it
    build = f"build it there with: bash {(tree / 'tools' / 'rust.sh').as_posix()} cargo build --release -p simd"
    try:
        docker("volume", "inspect", volume)  # `docker run` would make it
        out = docker("run", "--rm", "-v", f"{volume}:/target:ro", "debian:bookworm-slim", "sh", "-c",
                     "stat -c %Y /target/release/simd && cat /target/release/simd.d")  # fmt: skip
    except SimError:
        raise SimError(f"The simulator in {tree} hasn't been built, so {build}") from None
    built, _, files = out.decode().partition("\n")
    # Cargo's own list of the files it was built from, and Cargo's own test. tools/rust.sh has them at /w
    sources = [tree / name.removeprefix("/w/") for name in files.split() if name.startswith("/w/")]
    newer = [f for f in sources if not f.exists() or f.stat().st_mtime > int(built) + 1]
    if newer:
        at = datetime.datetime.fromtimestamp(int(built))
        raise SimError(f"The simulator in {tree} was built at {at:%H:%M on %B} {at.day}, before "
                       f"{newer[0].relative_to(tree).as_posix()} was last changed, so {build}")  # fmt: skip


class Stack:
    """One simulated printer's containers."""

    def __init__(self, printer: Printer):
        self.printer = printer
        self.host = printer.container("host")
        self.replaced = False  # Whether `up` got as far as taking the old containers away

    def compose(self, board: str, prepared: Path, *args: str) -> None:
        files = [prepare.HOST / "compose.yml", prepare.HOST / f"compose.{board}.yml"]
        flags = [flag for file in files for flag in ("-f", str(file))]
        env = self.printer.compose_env() | {"DW_PREPARED": prepared.as_posix()}
        if (made := prepared / "build.toml").exists():  # a design's own
            env["DW_BUILD_FILE"] = made.as_posix()
        docker("compose", *flags, *args, env=env)

    def build_host(self) -> str:
        """Build only the host's image, for running it on its own. Returns the image's name."""
        args = [a for pair in self.printer.build_args.items()
                for a in ("--build-arg", "=".join(pair))]  # fmt: skip
        docker("build", "--target", "host", *args, "-t", self.host, str(prepare.HOST))
        return self.host

    def up(self, prepared: Path, board: str, replace: bool = False) -> None:
        """New containers every time: that's what throws the last working copy away."""
        self.check_free(replace)
        if board == "simd":
            build_simulator()
        self.compose(board, prepared, "build")
        self.check_free(replace)  # Building can take minutes
        self.replaced = True
        # Everything goes first, so no old serial port or clock is left in /run/dw.
        # `--remove-orphans` only looks inside this printer's project: it takes the other board away.
        self.compose(board, prepared, "down", "--remove-orphans", "-t", "3")
        self.compose(board, prepared, "up", "-d")

    def running(self) -> list[str]:
        project = f"label=com.docker.compose.project={self.printer.project}"
        # Images that compose built carry the project's label too, and pass it on to any container
        # someone makes from them. Only compose's own containers have this one.
        ours = "label=com.docker.compose.project.working_dir"
        filters = ("--filter", project, "--filter", ours)
        return docker("ps", *filters, "--format", "{{.Names}}").decode().split()

    def origin(self) -> tuple[Path, datetime.datetime] | None:
        """The `host/` folder this printer was started from, and when. None if it isn't running."""
        found = self.running()
        started = []
        for c in json.loads(docker("inspect", *found)) if found else []:
            folder = c["Config"]["Labels"]["com.docker.compose.project.working_dir"]
            at = datetime.datetime.fromisoformat(c["State"]["StartedAt"][:19] + "+00:00")
            started.append((at, folder))
        if not started:
            return None
        at, folder = min(started)
        return Path(folder), at

    def check_free(self, replace: bool = False) -> None:
        """Raise InUse if `up` would end a print, or a printer that another folder started."""
        origin = None if replace else self.origin()
        if not origin:
            return
        folder, at = origin
        doing = Moonraker(self.printer.moonraker_url).job()
        if doing or not same_folder(folder, prepare.HOST):
            minutes = (datetime.datetime.now(datetime.timezone.utc) - at).total_seconds() / 60
            raise InUse(
                f"{self.printer.sim_name} is {doing or 'running'}, started {minutes:.0f} minutes ago "
                f"({at:%H:%M} UTC) from {folder.parent}, so nothing was changed; add --replace to "
                "end that and start it again.")  # fmt: skip

    def stop(self) -> list[str]:
        found = self.running()
        if found:
            docker("stop", "-t", "3", *found)
        return found

    def stop_ours(self) -> list[str]:
        """Stop it, unless another folder has started this printer since."""
        origin = self.origin()
        return self.stop() if origin and same_folder(origin[0], prepare.HOST) else []

    def files(self, path: str) -> dict[str, bytes]:
        """Read files out of the host container. Works when it's stopped, too."""
        archive = tarfile.open(fileobj=io.BytesIO(docker("cp", f"{self.host}:{path}", "-")))
        found = {}
        for member in archive:
            if member.isfile():
                _, _, rest = member.name.partition("/")
                found[rest or member.name] = archive.extractfile(member).read()
        return found

    def saved(self, prepared: Path) -> tuple[str, list[str]]:
        """What changed in the working copy since it was made, and Klipper's own backup files."""
        before = prepare.read_tree(prepared / "config")
        after = self.files(f"{DATA}/config")
        after.pop(".moonraker.conf.bkp", None)  # Moonraker always writes this copy of its settings.
        backups = [p for p in after if p not in before and p.startswith("printer-")]
        for path in backups:
            del after[path]
        # SAVE_CONFIG also re-indents old bed meshes. That isn't a change worth showing.
        for tree in (before, after):
            for path, data in tree.items():
                tree[path] = re.sub(rb"(?m)^#\*#[ \t]+", b"#*# ", data)
        return prepare.diff(before, after, "started with", "saved"), backups

    def prepared_folder(self) -> Path:
        """The run folder the current container was started with."""
        mounts = json.loads(docker("inspect", "--format", "{{json .Mounts}}", self.host))
        labels = json.loads(docker("inspect", "--format", "{{json .Config.Labels}}", self.host))
        source = next(m["Source"] for m in mounts if m["Destination"] == "/prepared")
        # Docker Desktop may report its own spelling of a Windows path; the label keeps ours.
        return Path(labels.get("gg.prepared", source))


def same_folder(a: Path, b: Path) -> bool:
    return os.path.normcase(a.resolve()) == os.path.normcase(b.resolve())


def container_output(name: str) -> bytes:
    """What a container printed, both streams together."""
    run = subprocess.run(["docker", "logs", name], stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)  # fmt: skip
    return run.stdout


class ApiError(SimError):
    pass


class TooSlow(ApiError):
    pass


class Moonraker:
    def __init__(self, base: str):
        self.base = base

    def call(self, method: str, path: str, body: bytes | None = None,
             kind: str = "application/json", timeout: float = 30):  # fmt: skip
        request = urllib.request.Request(self.base + path, data=body, method=method)
        if body is not None:
            request.add_header("Content-Type", kind)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                reply = json.loads(response.read())
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")
            try:
                text = json.loads(text)["error"]["message"]
            except (ValueError, KeyError, TypeError):
                pass
            raise ApiError(f"{text} (HTTP {e.code})") from None
        except (OSError, ValueError) as e:
            slow = isinstance(e, TimeoutError) or isinstance(getattr(e, "reason", None), TimeoutError)
            kind = TooSlow if slow else ApiError
            raise kind(f"no answer from {self.base}{path}: {e}") from None
        return reply.get("result", reply)

    def objects(self, *names: str) -> dict:
        query = "&".join(urllib.parse.quote(name) for name in names)
        return self.call("GET", f"/printer/objects/query?{query}")["status"]

    def gcode(self, script: str, timeout: float) -> None:
        """Run G-code and wait for it to finish. Klipper's error, if any, is raised."""
        body = json.dumps({"script": script}).encode()
        self.call("POST", "/printer/gcode/script", body, timeout=timeout)

    def upload(self, name: str, data: bytes, start: bool) -> dict:
        """The same request OrcaSlicer sends for "Upload" and "Upload and print"."""
        edge = uuid.uuid4().hex
        parts = [("print", "true" if start else "false"), ("path", "")]
        body = b"".join(
            f'--{edge}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
            for key, value in parts
        )
        body += (
            f'--{edge}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        body += data + f"\r\n--{edge}--\r\n".encode()
        kind = f"multipart/form-data; boundary={edge}"
        return self.call("POST", "/api/files/local", body, kind, timeout=300)

    def job(self) -> str:
        """What a restart would end, like "printing cube.gcode". Empty if that's nothing."""
        path = "/printer/objects/query?webhooks=state&print_stats=state,filename"
        try:
            status = self.call("GET", path, timeout=20)["status"]
        except TooSlow:  # On a busy PC. A print may well be running
            return "too busy to say whether it's printing"
        except (ApiError, KeyError, TypeError):
            return "unable to confirm whether it's printing"
        stats = status.get("print_stats", {})
        # After a shutdown the print is over, whatever it said last
        state = status.get("webhooks", {}).get("state")
        if state == "shutdown" or (state == "ready" and stats.get("state") in ("standby", "complete", "cancelled", "error")):
            return ""
        if state != "ready" or stats.get("state") not in ("printing", "paused"):
            return "unable to confirm whether it's printing"
        paused = "paused while " if stats["state"] == "paused" else ""
        return f"{paused}printing {stats.get('filename', 'an unknown file')}"

    def state(self) -> tuple[str, str]:
        try:
            info = self.call("GET", "/printer/info", timeout=5)
        except ApiError as e:
            return "offline", str(e)
        return info["state"], info["state_message"].strip()

    def wait_ready(self, timeout: float) -> None:
        """Return when Klipper and Moonraker are. Raise with Klipper's reason if it won't be.

        Moonraker answers before it has finished connecting to Klipper. A print started in that
        moment leaves it with the wrong idea of the job, and it then refuses later ones. Listing the
        temperature sensors is the last thing it does.
        """
        end = time.monotonic() + timeout
        state, message = self.state()
        while state in ("offline", "startup") and time.monotonic() < end:
            time.sleep(1)
            state, message = self.state()
        if state != "ready":
            raise SimError(f"Klipper is '{state}', not ready: {message}")
        while not self.call("GET", "/server/temperature_store"):
            if time.monotonic() > end:
                raise SimError("Klipper is ready, but Moonraker hasn't finished connecting to it")
            time.sleep(0.2)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    start = commands.add_parser("up", help="start from a fresh copy of the config")
    start.add_argument("--board", choices=BOARDS, default="simd")
    start.add_argument("--wait", type=float, default=120, help="seconds to wait for Ready")
    start.add_argument("--replace", action="store_true", help=REPLACE)
    show = commands.add_parser("saved", help="show what was saved in the working copy")
    end = commands.add_parser("stop", help="stop the containers and keep the working copy")
    for command in (start, show, end):
        command.add_argument("printer", nargs="?", default=DEFAULT, choices=names())
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    printer = Printer.load(args.printer)
    stack = Stack(printer)
    try:
        if args.command == "up":
            stack.check_free(args.replace)  # Before the run folder is written again
            run = prepare.prepare(args.printer)
            print(prepare.report(run), "\n", flush=True)
            stack.up(Path(run["folder"]), args.board, args.replace)
            print(f"Mainsail: {printer.mainsail_url}\nMoonraker: {printer.moonraker_url}", flush=True)
            Moonraker(printer.moonraker_url).wait_ready(args.wait)
            print(f"{printer.sim_name}: Klipper is ready.")
        elif args.command == "saved":
            changes, backups = stack.saved(stack.prepared_folder())
            print(changes or "Nothing was saved.")
            if backups:
                print(f"\nBackups Klipper made: {', '.join(backups)}")
            print("\nThis is only the simulator's copy. The next `up` throws it away.")
        else:
            found = stack.stop()
            print(f"Stopped {', '.join(found)}" if found else f"{printer.sim_name} isn't running.")
    except (SimError, prepare.PrepareError) as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
