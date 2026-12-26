"""Check a printer's config and a G-code file with Klipper's batch mode. Takes seconds.

    uv run --no-project python tests/batch_check.py voron-24 [--gcode FILE]

Uses the boards' own firmware dictionaries, so a pin the board doesn't have is refused. It
finds config errors, macro errors, unknown commands and out-of-range moves. In this mode every
endstop "triggers" and every temperature wait is skipped: it says nothing about homing, leveling
or heating. `run_test.py` does those. With no file, it uses the test cube.
"""

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))

import prepare  # noqa: E402
import sim  # noqa: E402
from make_cube import make_cube  # noqa: E402
from printer import Printer, names  # noqa: E402

DICTS = ROOT / "firmware" / "out"
BAD = re.compile(r"Traceback|^ERROR|Unknown command|Error evaluating|Error on '|^!! ")


def build(printer: Printer) -> str:
    """Make what's missing. Returns the name of the printer's own host image."""
    if not all((DICTS / f"{d}.dict").exists() for d in printer.dictionaries.values()):
        sim.run_script(ROOT / "firmware" / "build.sh")
    return sim.Stack(printer).build_host()


def batch(printer: Printer, image: str, prepared: Path, gcode: bytes) -> list[str]:
    """Run it. Returns the reasons it failed, or an empty list."""
    boards = printer.dictionaries
    dicts = [f"/dicts/{boards['mcu']}.dict"]
    dicts += [f"{name}=/dicts/{d}.dict" for name, d in boards.items() if name != "mcu"]
    # The files go in through read-only mounts. The G-code is temporary, never kept.
    with tempfile.TemporaryDirectory(dir=ROOT / "local") as folder:
        (Path(folder) / "job.gcode").write_bytes(gcode)
        run = subprocess.run(
            ["docker", "run", "--rm", "--name", f"gg-{printer.id}-batch", "--network", "none",
             "--entrypoint", "batch.sh",
             "-v", f"{prepared.as_posix()}:/prepared:ro", "-v", f"{DICTS.as_posix()}:/dicts:ro",
             "-v", f"{Path(folder).as_posix()}:/gcode:ro",
             image, "/gcode/job.gcode", *dicts],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
        )  # fmt: skip
    lines = run.stdout.decode(errors="replace").splitlines()
    reasons = [line.strip() for line in lines if BAD.search(line)]
    finished = any("Exiting (print time" in line for line in lines)
    if run.returncode or not finished:
        # Klipper logs the G-code or config error that stopped it as its last warning.
        why = [line for line in lines if line.startswith(("WARNING:", "ERROR:"))][-1:]
        reasons.append(f"Klipper stopped early (exit code {run.returncode}):")
        reasons += why or lines[-6:]
    return reasons


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", choices=names())
    parser.add_argument("--gcode", type=Path, help="default: the test cube")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        printer = Printer.load(args.printer)
        image = build(printer)
        out = ROOT / "local" / "run" / f"{args.printer}-batch"
        run = prepare.prepare(args.printer, out=out)
        cube = make_cube(material=printer.material).encode()
        gcode = args.gcode.read_bytes() if args.gcode else cube
        reasons = batch(printer, image, out, gcode)
    except (sim.SimError, prepare.PrepareError, OSError) as e:
        reasons, run = [str(e)], {"config_sha256": "?"}
    print(f"{'FAIL' if reasons else 'PASS'}  {args.printer} at {run['config_sha256'][:10]}: "
          f"config and {args.gcode or 'test cube'} in batch mode")  # fmt: skip
    for reason in reasons[:15]:
        print(f"      {reason}")
    return 1 if reasons else 0


if __name__ == "__main__":
    sys.exit(main())
