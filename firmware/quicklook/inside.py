"""Make a quick look in the app, inside the container that's always there for it (docker/Dockerfile).

    python3 inside.py voron-24 FILE.gcode      prints `making <name>`, then where the result is
    python3 inside.py --clean voron-24 ...     after a stop: nothing is being made anymore, or waiting for it

The same two programs as quicklook.py starts: Klipper's batch mode, and `simd quicklook`, which
reads what Klipper writes. web/server/quicklook.ts runs this one at a time, and closes its input to stop it.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import BinaryIO

from shared import result_name, clean_name, dictionary_args, look_command, machine_sha256, ready_config, write_index

RESULTS = Path("/files/quicklook")
SCRATCH = Path("/scratch")  # uploads, and over 1 GB more for a large file
WORK = SCRATCH / "work"
KILLED = -9




def sha256_of(f: BinaryIO) -> str:
    sha256 = hashlib.sha256()
    while piece := f.read(1 << 20):
        sha256.update(piece)
    return sha256.hexdigest()


def make(printer: str, gcode: Path) -> tuple[str, dict | None]:
    """Returns where the result is, or the name and the reason there's none."""
    with gcode.open("rb") as f:  # never the whole file in memory: some are over 500 MB
        sha256 = sha256_of(f)
    name = clean_name(gcode.name, sha256)
    out = RESULTS / printer
    name = result_name(out, name)
    out.mkdir(parents=True, exist_ok=True)

    shutil.rmtree(WORK, ignore_errors=True)
    job, scratch, build = WORK / "job", WORK / "tmp", WORK / "printers" / printer / "build.toml"
    shutil.copytree(Path("/srv/prepared") / printer, job)
    ready_config(job, f"{scratch}/notes.jsonl")
    scratch.mkdir()
    build.parent.mkdir(parents=True)
    shutil.copy(job / "build.toml", build)
    run = json.loads((job / "run.json").read_text())
    about = {
        "gcode": {"name": gcode.name, "bytes": gcode.stat().st_size, "sha256": sha256},
        "config_sha256": run["config_sha256"],
        "build": f"printers/{printer}/build.toml",
        "build_sha256": hashlib.sha256(build.read_bytes()).hexdigest(),
        "machine_sha256": machine_sha256(Path("/srv/printers") / printer),
        "commit": "",
        "uncommitted": False,
    }
    (job / "about.json").write_text(json.dumps(about))
    dicts = dictionary_args(json.loads((job / "boards.json").read_text()), "/srv/firmware/out")
    env = {**os.environ, "DW_PREPARED": str(job), "DW_KLIPPER": "/opt", "DW_JOB": str(gcode),
           "DW_TMP": str(scratch)}  # fmt: skip
    shutil.rmtree("/home/dw/printer_data", ignore_errors=True)
    look = look_command(["/opt/simd/simd"], str(job / "about.json"), dicts, str(build), str(out / f"{name}.dwql"), str(scratch))

    print(f"making {name}", flush=True)
    write_index(out, making=name)
    said, code, groups = "it said nothing", 1, []
    stopped = threading.Event()

    def end() -> None:
        for group in groups:
            try:
                os.killpg(group.pid, 9)
            except ProcessLookupError:
                pass

    def watch() -> None:
        while os.read(asked, 1024):
            pass
        stopped.set()
        end()

    # Keep our own input for ourselves: it closes when this has to stop
    asked = os.dup(0)
    nothing = {"stdin": subprocess.DEVNULL, "start_new_session": True}
    groups.append(subprocess.Popen(["bash", "/srv/firmware/quicklook/run.sh", *dicts], env=env, **nothing))
    groups.append(subprocess.Popen(look, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
                                   errors="replace", **nothing))  # fmt: skip
    threading.Thread(target=watch, daemon=True).start()
    try:
        for line in groups[1].stdout:
            print(line, end="", file=sys.stderr, flush=True)
            said = line.strip() or said
        code = groups[1].wait()
    finally:
        end()
        for group in groups:
            group.wait()
        shutil.rmtree(WORK, ignore_errors=True)
    failed = None
    if stopped.is_set():
        failed = {"name": name, "text": "stopped by hand"}
        shutil.rmtree(out / f"{name}.part", ignore_errors=True)
    elif code == KILLED:
        failed = {"name": name, "text": "it was killed: it needed more memory than quick look may use"}
    elif code:
        failed = {"name": name, "text": said[len("quicklook: "):] if said.startswith("quicklook: ") else said}
    write_index(out, failed=failed)
    return str(out / f"{name}.dwql"), failed


def main() -> int:
    if sys.argv[1] == "--clean":
        for left in SCRATCH.iterdir():
            shutil.rmtree(left, ignore_errors=True)
        for printer in sys.argv[2:]:
            folder = RESULTS / printer
            folder.mkdir(parents=True, exist_ok=True)
            for part in folder.glob("*.part"):
                shutil.rmtree(part, ignore_errors=True)
            write_index(folder)
        return 0
    result, failed = make(sys.argv[1], Path(sys.argv[2]))
    if failed:
        print(f"quicklook: {failed['text']}", file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
