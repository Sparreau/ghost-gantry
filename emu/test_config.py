"""Check the config of a printer with an EMU with 5 and 10 lanes in Klipper's batch mode. Takes a minute.

    uv run --no-project python emu/test_config.py [--lanes 5]

Real Klipper 0.14 and unmodified Happy Hare read the config against the boards' own dictionaries, so
an unknown pin, option or command is refused, and then run a short job that parks and cuts. There are
no tool changes: with no board attached no filament sensor ever changes, so Happy Hare can't load.
"""

import argparse
import dataclasses
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "tests"), str(ROOT / "emu")]

import batch_check  # noqa: E402
import make_config  # noqa: E402
import prepare  # noqa: E402
import sim  # noqa: E402
from printer import Printer, designs  # noqa: E402

LANE = "v0.14.0-stm32g0b1xx-slb"

JOB = """
MMU ENABLE=1
MMU_STATUS
MMU_SENSORS
MMU_LED
MMU_FAN
PRINT_START BED=105 HOTEND=250
G1 X100 Y100 Z0.3 F6000
G1 X150 E2 F1200
_MMU_SAVE_POSITION
_MMU_PARK
_MMU_CUT_TIP
_MMU_RESTORE_POSITION
G1 X100 E2 F1200
PRINT_END
"""


def check(lanes: int) -> list[str]:
    printer = Printer.load(designs()[0])
    boards = dict(printer.dictionaries)
    boards |= {f"unit0_gate{lane}": LANE for lane in range(lanes)}
    printer = dataclasses.replace(printer, dictionaries=boards, design=printer.design | {"lanes": lanes})
    batch_check.DICTS = ROOT / printer.design["firmware"]
    if missing := {d for d in boards.values() if not (batch_check.DICTS / f"{d}.dict").exists()}:
        built = f"{batch_check.DICTS.relative_to(ROOT).as_posix()}/ lacks {', '.join(sorted(missing))}"
        return [f"The boards' firmware isn't built: {built}. Run: bash firmware/build.sh"]
    out = ROOT / "local" / "run" / f"{printer.name}-batch-{lanes}"
    prepare.prepare_design(printer, out)
    # Every probe "triggers" at the bottom of Z here, and Klipper refuses a mesh 5 mm down with fade.
    config = out / "config" / "printer.cfg"
    text = config.read_text(encoding="utf-8")
    config.write_text(text.replace("fade_end: 5.0", "fade_end: 0"), encoding="utf-8", newline="\n")
    return batch_check.batch(printer, sim.Stack(printer).build_host(), out, JOB.encode())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--lanes", type=int, action="append")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    failed = 0
    for lanes in args.lanes or [5, 10]:
        started = time.monotonic()
        try:
            reasons = check(lanes)
        except (make_config.ConfigError, sim.SimError) as e:
            reasons = [str(e)]
        failed += bool(reasons)
        took = time.monotonic() - started
        print(f"{'FAIL' if reasons else 'PASS'}  {lanes} lanes, {lanes + 2} boards ({took:.0f} s)")
        for reason in reasons[:15]:
            print(f"      {reason[:300]}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
