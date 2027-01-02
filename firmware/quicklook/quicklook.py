"""Quick look: work out a whole print in minutes, without running the boards or waiting for them.

    uv run --no-project python firmware/quicklook/quicklook.py voron-24 FILE.gcode

Klipper's batch mode turns the file into what each board would be sent, and `simd quicklook` drives
the same machine model with it. The result goes to `local/quicklook/<printer>/<file>.dwql` in the
main checkout, where the page's own server can read it. While it's being made, `<file>.part/` beside
it holds what there is so far. docs/architecture.md describes both.

It needs `bash tools/rust.sh cargo build --release -p simd` in this checkout first. For a printer that's
only a design, its firmware has to be built too; DW_FIRMWARE names the folder if it isn't this checkout's.
"""

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / "host"))
sys.path.insert(0, str(ROOT / "tests"))

import batch_check  # noqa: E402
import prepare  # noqa: E402
import printer as printers  # noqa: E402
import sim  # noqa: E402
from printer import Printer, names  # noqa: E402
from shared import (result_name, clean_name, dictionary_args, look_command, machine_sha256,  # noqa: E402
                    ready_config, write_index)  # fmt: skip

# So a mistake ends the run and not the PC. Klipper itself needs 32 MB; the rest of its share is
# Linux keeping files in memory, which would grow to whatever is allowed
MEMORY = {"klipper": "512m", "simd": "2g"}
KILLED = 137


def git(*args: str) -> str:
    run = subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True, check=True)
    return run.stdout.strip()


def host_image(printer: Printer, stock: bool = False) -> str:
    """The printer's own Klipper with `free-sent-messages.patch`, or without it. The names are ours:
    the printer's image belongs to whoever runs it, maybe from another checkout. Docker keeps the
    layers, so this takes a few seconds once they're made."""
    names = {stage: f"gg-fw-quicklook-{stage}-{printer.id}" for stage in ("build", "host")}

    def make(folder: Path, name: str, args: dict[str, str], *more: str) -> str:
        pairs = [a for k, v in args.items() for a in ("--build-arg", f"{k}={v}")]
        sim.docker("build", *more, *pairs, "-t", name, str(folder))
        return name

    for stage, name in names.items():
        make(prepare.HOST, name, printer.build_args, "--target", stage)
    if stock:
        return names["host"]
    stages = {stage.upper(): name for stage, name in names.items()}
    return make(HERE, f"gg-fw-quicklook-patched-{printer.id}", stages)


def boards(printer: Printer, build: Path) -> tuple[Path, dict[str, str]]:
    """The folder of dictionaries, and each board's own by Klipper's name for it."""
    found = printer.boards(build)
    if not printer.design:
        folder = batch_check.DICTS
        if not all((folder / f"{d}.dict").exists() for d in found.values()):
            sim.run_script(ROOT / "firmware" / "build.sh")
        return folder, found
    folder = Path(os.environ.get("DW_FIRMWARE") or ROOT / printer.design["firmware"])
    if missing := {d for d in found.values() if not (folder / f"{d}.dict").exists()}:
        raise sim.SimError(f"not in {folder}: {', '.join(sorted(missing))}. Build them first")
    return folder, found


def about(printer: Printer, run: dict, build: Path, gcode: Path, data: bytes, sha256: str) -> dict:
    """What it was made from, so the page can tell when a result is out of date."""
    return {
        "gcode": {"name": gcode.name, "bytes": len(data), "sha256": sha256},
        "config_sha256": run["config_sha256"],
        "build": f"printers/{printer.name}/build.toml",
        "build_sha256": hashlib.sha256(build.read_bytes()).hexdigest(),
        "machine_sha256": machine_sha256(printers.folder(printer.name), printers.config_folder(printer.name)),
        "commit": git("rev-parse", "HEAD"),
        "uncommitted": bool(git("status", "--porcelain", "--untracked-files=no")),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", choices=names())
    parser.add_argument("gcode", type=Path)
    parser.add_argument("--stock", action="store_true", help="with Klipper exactly as it is, to compare: "
                        "<file>-stock.dwql")  # fmt: skip
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        printer = Printer.load(args.printer)
        data = args.gcode.read_bytes()
        image = host_image(printer, args.stock)
        job = ROOT / "local" / "run" / f"{printer.name}-quicklook"
        run = prepare.prepare(args.printer, out=job)
        build = job / "build.toml" if printer.design else printer.build_file()
        folder, dictionaries = boards(printer, build)
    except (sim.SimError, prepare.PrepareError, OSError) as e:
        print(f"quicklook: {e}", file=sys.stderr)
        return 1

    ready_config(job)
    sha256 = hashlib.sha256(data).hexdigest()
    (job / "about.json").write_text(json.dumps(about(printer, run, build, args.gcode, data, sha256)))
    # The main checkout's local/, shared by every worktree: the page is served from there
    shared = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")).parent
    out = shared / "local" / "quicklook" / printer.name
    out.mkdir(parents=True, exist_ok=True)

    dicts = dictionary_args(dictionaries)
    build_inside = f"/printers/{printer.name}/build.toml"  # simd takes the printer's id from here
    target = os.environ.get("DW_SIMD_TARGET", f"gg-target-{ROOT.name}")
    name = f"gg-fw-quicklook-{printer.id}"
    result = result_name(out, clean_name(args.gcode.name, sha256) + ("-stock" if args.stock else ""))
    klipper = {
        name: "/tmp",
        job: "/prepared:ro",
        args.gcode.resolve(): "/job/job.gcode:ro",
        folder: "/dicts:ro",
        HERE: "/quicklook:ro",
    }
    reader = {
        name: "/tmp:ro",
        job / "about.json": "/job/about.json:ro",
        build: f"{build_inside}:ro",
        folder: "/dicts:ro",
        target: "/target:ro",
        out: "/out",
    }
    look = look_command(["/target/release/simd"], "/job/about.json", dicts, build_inside, f"/out/{result}.dwql")
    if subprocess.run(["docker", "container", "inspect", name], capture_output=True).returncode == 0:
        print(f"quicklook: one is already running for {printer.name}: {name}", file=sys.stderr)
        return 1
    # Two containers, as the host image's C library is older than the one simd is built with
    try:
        clear(name)
        write_index(out, making=result)
        sim.docker("volume", "create", name)
        sim.docker(*container(f"{name}-klipper", klipper, MEMORY["klipper"]), "-d", "--entrypoint", "bash",
                   image, "/quicklook/run.sh", *dicts)  # fmt: skip
        command = [*container(name, reader, MEMORY["simd"]), "--rm", "debian:bookworm-slim", *look]
        code, said = follow(["docker", *command])
        if code == KILLED:
            said = f"quicklook: it was killed: stopped by someone, or it needed more than {MEMORY['simd']} of memory"
            print(said, file=sys.stderr)
    except sim.SimError as e:
        code, said = 1, f"quicklook: {e}"
        print(said, file=sys.stderr)
    except KeyboardInterrupt:
        code, said = 1, "quicklook: stopped by hand"
    finally:
        clear(name)
    write_index(out, failed=code and {"name": result, "text": said.removeprefix("quicklook: ")} or None)
    if code == 0:
        print(out / f"{result}.dwql")
    return code


def follow(command: list[str]) -> tuple[int, str]:
    """Run it, showing what it says as it says it. Returns its exit code and last line."""
    pipe = {"stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT}
    last = "it said nothing"
    with subprocess.Popen(command, encoding="utf-8", errors="replace", **pipe) as run:
        for line in run.stdout:
            print(line, end="", file=sys.stderr, flush=True)
            last = line.strip() or last
    return run.returncode, last


def container(name: str, mounts: dict, memory: str) -> list[str]:
    args = ["run", "--init", "--name", name, "--network", "none", "--memory", memory]
    # The image carries the printer's own compose project, whose tools would stop this container
    args += ["--label", "com.docker.compose.project=gg-fw-quicklook"]
    for host, inside in mounts.items():
        path = host.as_posix() if isinstance(host, Path) else host
        args += ["-v", f"{path}:{inside}"]
    return args


def clear(name: str) -> None:
    """Remove this printer's own quick look containers and the volume between them."""
    for args in (["rm", "-f", f"{name}-klipper", name], ["volume", "rm", "-f", name]):
        subprocess.run(["docker", *args], capture_output=True)


if __name__ == "__main__":
    sys.exit(main())
