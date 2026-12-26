"""Break the filament changer in the middle of a print, and see what Happy Hare makes of it.

    uv run --no-project python host/sim.py up ten-color
    uv run --no-project python emu/fault_print.py

Prints the two-color plate. Each fault below starts at a given moment of the print. When Happy Hare
pauses, the test does what its message asks: fix the cause, MMU_RECOVER, load the tool
again, RESUME. It passes if every fault but the failed cut was noticed and the print still finished.
Happy Hare can't notice a cut that didn't go through until the uncut tip jams, if it does.
"""

import datetime
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "emu")]
from color_print import marks, write  # noqa: E402
from printer import Printer, designs  # noqa: E402
from sim import ApiError, Moonraker  # noqa: E402
from state import State  # noqa: E402

# When it starts: a mark in the G-code. "asked" is just before the change, "changed" just after it.
FAULTS = [("0 asked", "failed_cut"), ("1 asked", "stuck_filament"), ("2 changed", "tangled_spool"),
          ("3 changed", "empty_spool")]  # fmt: skip
WAIT_S = 600


def paused(moonraker: Moonraker) -> str | None:
    now = moonraker.objects("print_stats", "mmu", "pause_resume")
    if now["print_stats"]["state"] in ("error", "cancelled"):
        raise ApiError(now["print_stats"].get("message") or now["print_stats"]["state"])
    if now["mmu"]["is_paused"] or now["pause_resume"]["is_paused"]:
        return now["mmu"]["reason_for_pause"] or "paused, no reason given"
    return None


def until(moonraker: Moonraker, since: float, mark: str) -> tuple[bool, str | None]:
    """Waits for a mark in the print. Stops early if the print pauses, and says why."""
    end = time.time() + WAIT_S
    while time.time() < end:
        if mark in marks(moonraker, since):
            return True, None
        if why := paused(moonraker):
            return False, why
        time.sleep(1)
    return False, f"nothing happened for {WAIT_S} s"


def recover(moonraker: Moonraker, state: State, tool: int, new_spool: bool) -> None:
    if new_spool:
        # What's left in the tube goes back out at the lane, by hand after the eject button.
        moonraker.gcode("MMU_RECOVER", 600)
        moonraker.gcode("MMU_EJECT", 600)
        state.command("unload_filament", tool=tool)
        time.sleep(3)
        state.command("load_filament", tool=tool, material="ABS", color="#161618", diameter=1.75)
        time.sleep(10)
    moonraker.gcode("MMU_RECOVER", 600)
    moonraker.gcode(f"T{tool}", 600)
    moonraker.gcode("RESUME", 600)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    printer = Printer.load(sys.argv[1] if len(sys.argv) > 1 else designs()[0])
    moonraker = Moonraker(printer.moonraker_url)
    moonraker.wait_ready(60)
    text, changes = write(2, 6, 1.0)
    state = State(printer.ports["simd"], ("changer",))
    state.start()
    since = time.time() - 1
    moonraker.upload("faults.gcode", text.encode(), start=True)
    out = []
    for n, (mark, fault) in enumerate(FAULTS):
        reached, why = until(moonraker, since, mark)
        if not reached:
            print(f"The print stopped before {fault}: {why}")
            break
        state.command("fault", name=fault, on=True)
        began, before = time.time(), state.frames[-1][1]["changer"]["trouble"]
        goal = FAULTS[n + 1][0] if n + 1 < len(FAULTS) else f"{len(changes) - 1} purged"
        got_there, why = until(moonraker, since, goal)
        trouble = state.frames[-1][1]["changer"]["trouble"]
        row = {"fault": fault, "noticed": not got_there, "after_s": round(time.time() - began, 1),
               "happy_hare": why, "really": trouble if trouble != before else None}  # fmt: skip
        out.append(row)
        print(json.dumps(row), flush=True)
        if fault != "empty_spool":
            state.command("fault", name=fault, on=False)
        if why:
            tool = changes[int(mark.split()[0])]["to"]
            recover(moonraker, state, tool, new_spool=fault == "empty_spool")
            row["resumed"] = paused(moonraker) is None
            print("  resumed" if row["resumed"] else f"  still paused: {paused(moonraker)}", flush=True)
            if not row["resumed"]:
                break
    end = time.time() + WAIT_S
    while (now := moonraker.objects("print_stats")["print_stats"])["state"] == "printing":
        if time.time() > end:
            break
        time.sleep(3)
    result = {"end": now["state"], "faults": out}
    stamp = datetime.datetime.now(datetime.UTC).strftime("%Y%m%d-%H%M%S")
    folder = ROOT / "local/results" / f"{stamp}-faults"
    folder.mkdir(parents=True)
    (folder / "result.json").write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8")
    print(now["state"], folder)
    good = len(out) == len(FAULTS) and all(r["noticed"] for r in out if r["fault"] != "failed_cut")
    return 0 if good and now["state"] == "complete" else 1


if __name__ == "__main__":
    sys.exit(main())
