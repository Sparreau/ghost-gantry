"""Print a test plate in several colors on the running simulator, and measure every change.

    $env:DW_LANES=5; uv run --no-project python host/sim.py up ten-color
    uv run --no-project python emu/color_print.py --colors 2 --layers 4

One 20 mm tile for each color, every layer in every color, with OrcaSlicer's order: each layer
starts with the color the last one ended with. The G-code is written as OrcaSlicer writes it with
the EMU guide's settings: Happy Hare's start and end lines, `T<n>` for a change, and a prime tower
that takes OrcaSlicer's own flush volumes (`emu/orca/flush_volumes.json`, plus what the printer
preset adds) times `--multiplier`. Heat and flow are usual ones for ABS.

Reported for each change, in simulated time: how long it took until the tile's first line, what was
purged, and how far the color still was from the new one then (delta E; under 2 can't be seen).
Results go to `local/results/<time>-colors-<n>/`. Nothing but the numbers is meant for git.
"""

import argparse
import datetime
import json
import math
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "emu")]

from printer import Printer, designs  # noqa: E402
from sim import ApiError, Moonraker  # noqa: E402
from state import State  # noqa: E402

FLUSH = json.loads((ROOT / "emu/orca/flush_volumes.json").read_text(encoding="utf-8"))
AREA = math.pi * (1.75 / 2) ** 2
ABS_G_PER_MM3 = 0.00104
WIDTH, LAYER = 0.45, 0.2
TILE = 20.0
TOWER = (200.0, 60.0, 90.0)  # its corner and width
TOWER_WIDTH = 0.5
# Usual for ABS. OrcaSlicer adds the printer preset's nozzle_volume to every flush.
NOZZLE_C, PURGE_MM3_S, NOZZLE_VOLUME = 265, 15.0, 60
SPEED = 80.0
# A bed at 60 heats in a third of the time that ABS needs, and changes take as long as at 100.
START = """\
MMU_START_SETUP INITIAL_TOOL={first} TOTAL_TOOLCHANGES=!total_toolchanges! \
REFERENCED_TOOLS=!referenced_tools! TOOL_COLORS=!colors! TOOL_TEMPS=!temperatures! \
TOOL_MATERIALS=!materials! FILAMENT_NAMES=!filament_names! PURGE_VOLUMES=!purge_volumes!
MMU_START_CHECK
PRINT_START HOTEND={nozzle} BED=60 CHAMBER=0
MMU_START_LOAD_INITIAL_TOOL
"""


def order(colors: int, layers: int) -> list[list[int]]:
    """Up and down in turn, so the color that ends a layer starts the next."""
    return [list(range(colors))[:: -1 if n % 2 else 1] for n in range(layers)]


class Writer:
    def __init__(self):
        self.lines, self.purged, self.used = [], 0.0, 0.0

    def add(self, text: str) -> None:
        self.lines.append(text)

    def go(self, x: float, y: float) -> None:
        self.add(f"G1 X{x:.3f} Y{y:.3f} F12000")

    def line(self, x: float, y: float, x0: float, y0: float, area: float, speed: float) -> float:
        volume = math.hypot(x - x0, y - y0) * area
        self.add(f"G1 X{x:.3f} Y{y:.3f} E{volume / AREA:.5f} F{speed * 60:.0f}")
        return volume

    def zigzag(self, x: float, y: float, w: float, h: float, step: float, speed: float,
               volume: float = math.inf) -> tuple[float, float]:  # fmt: skip
        """Fill a rectangle from the front, or as much of it as `volume` needs. Returns the
        volume and how far back it got."""
        done, row = 0.0, 0
        self.go(x, y)
        while row * step <= h and done < volume:
            left, right = (x, x + w) if row % 2 == 0 else (x + w, x)
            done += self.line(right, y + row * step, left, y + row * step, step * LAYER, speed)
            row += 1
            if row * step <= h and done < volume:
                done += self.line(right, y + row * step, right, y + (row - 1) * step,
                                  step * LAYER, speed)  # fmt: skip
        return done, row * step


def volume(old: int, new: int) -> int:
    return FLUSH["mm3"][old][new] + NOZZLE_VOLUME if old != new else 0


def tile(tool: int) -> tuple[float, float]:
    return 40.0 + tool % 5 * 26.0, 80.0 + tool // 5 * 26.0


def write(colors: int, layers: int, multiplier: float) -> tuple[str, list[dict]]:
    """The G-code, and each change with its flush volume."""
    w, changes, plan = Writer(), [], order(colors, layers)
    loaded = plan[0][0]
    w.add(START.format(first=loaded, nozzle=NOZZLE_C))
    w.add("G90\nM83\nG92 E0\nG1 Z0.4 F900")
    # The new filament's first drops, before anything that shows.
    w.zigzag(TOWER[0], 40.0, TOWER[2], 4.0, TOWER_WIDTH, 60.0)
    for n, tools in enumerate(plan):
        w.add(f";LAYER_CHANGE\n;Z:{(n + 1) * LAYER:.2f}\nG1 Z{(n + 1) * LAYER:.3f} F900")
        w.add(f"SET_PRINT_STATS_INFO CURRENT_LAYER={n + 1}\n_MMU_UPDATE_HEIGHT")
        back = TOWER[1]
        for tool in tools:
            if tool != loaded:
                k = len(changes)
                flush = volume(loaded, tool) * multiplier
                w.add(f"M400\nM118 mark {k} asked")
                w.add(f"; CP TOOLCHANGE START\nT{tool}\n; CP TOOLCHANGE WIPE")
                w.add(f"M400\nM118 mark {k} changed")
                speed = PURGE_MM3_S / (LAYER * TOWER_WIDTH)
                got, depth = w.zigzag(TOWER[0], back, TOWER[2], 250.0, TOWER_WIDTH, speed, flush)
                back += depth + 1.0
                w.purged += got
                w.add(f"; CP TOOLCHANGE END\nM400\nM118 mark {k} purged")
                changes.append({"from": loaded, "to": tool, "layer": n + 1, "tower_mm3": got})
                loaded = tool
            x, y = tile(tool)
            w.add(f";TYPE:Outer wall\n; tile {tool}")
            w.used += w.zigzag(x, y, TILE, TILE, WIDTH, SPEED)[0]
    w.add("M400\nM118 mark end\nMMU_END\nPRINT_END")
    names = [FLUSH["names"][i] for i in range(colors)]
    matrix = [str(volume(a, b)) for a in range(colors) for b in range(colors)]
    head = ["; generated by OrcaSlicer 2.5.4 on 2026-01-01 at 00:00:00 UTC",
            "; (written by emu/color_print.py in that form)",
            f"; total layer number: {layers}", ""]  # fmt: skip
    tail = ["; CONFIG_BLOCK_START",
            "; filament_colour = " + ";".join("#" + FLUSH["colors"][i] for i in range(colors)),
            "; extruder_colour = " + ";".join("#" + FLUSH["colors"][i] for i in range(colors)),
            "; filament_type = " + ";".join(["ABS"] * colors),
            "; filament_settings_id = " + ";".join(f'"{n}"' for n in names),
            "; nozzle_temperature = " + ",".join([str(NOZZLE_C)] * colors),
            f"; flush_multiplier = {multiplier}",
            "; flush_volumes_matrix = " + ",".join(matrix),
            "; CONFIG_BLOCK_END"]  # fmt: skip
    return "\n".join(head + w.lines + tail) + "\n", changes


def marks(moonraker: Moonraker, since: float) -> dict[str, float]:
    store = moonraker.call("GET", "/server/gcode_store?count=1000")["gcode_store"]
    out = {}
    for entry in store:
        found = re.search(r"mark (\d+ \w+|end)", entry["message"])
        if found and entry["type"] == "response" and entry["time"] >= since:
            out[found[1]] = entry["time"]
    return out


def run(args, folder: Path) -> dict:
    printer = Printer.load(args.printer)
    moonraker = Moonraker(printer.moonraker_url)
    moonraker.wait_ready(60)
    text, changes = write(args.colors, args.layers, args.multiplier)
    (folder / "plate.gcode").write_text(text, encoding="utf-8", newline="\n")
    state = State(printer.ports["simd"], ("changer",))
    state.start()
    begin, found = time.time(), {}
    if not moonraker.upload("colors.gcode", text.encode(), start=True).get("print_started"):
        raise RuntimeError("The simulated printer did not start the color print.")
    end = begin + args.timeout * 60
    status = "timed out"
    while time.time() < end:
        time.sleep(3)
        try:
            found |= marks(moonraker, begin - 1)
            now = moonraker.objects("print_stats", "mmu")
        except ApiError as e:
            status = f"stopped: {e}"
            break
        status = now["print_stats"]["state"]
        if status not in ("printing", "standby") or now["mmu"]["is_paused"]:
            status = f"paused: {now['mmu']['reason_for_pause']}" if now["mmu"]["is_paused"] else status
            break
    else:
        status = "timed out"
    if not status.startswith("stopped"):
        found |= marks(moonraker, begin - 1)
    used = {0}
    for k, change in enumerate(changes):
        # Happy Hare measures a lane's tube the first time it's used, which is slower.
        change["first_use"] = change["to"] not in used
        used.add(change["to"])
        frames = {m: state.at(found[f"{k} {m}"]) for m in ("asked", "changed", "purged")
                  if f"{k} {m}" in found}  # fmt: skip
        if len(frames) < 3:
            break
        t = {m: f["t"] for m, f in frames.items()}
        done = frames["purged"]["changer"]
        change |= {"change_s": round(t["changed"] - t["asked"], 1),
                   "tower_s": round(t["purged"] - t["changed"], 1),
                   "purged_mm3": round(done["since_change_mm3"], 1),
                   "delta_e": round(done["off_color"], 1)}  # fmt: skip
    last = state.frames[-1][1]["changer"] if state.frames else {}
    done = [c for c in changes if "delta_e" in c]
    result = {"status": status, "colors": args.colors, "layers": args.layers,
              "multiplier": args.multiplier, "changes_planned": len(changes),
              "changes_done": len(done), "changes": changes, "cuts": last.get("cuts"),
              "failed_cuts": last.get("failed_cuts"), "trouble": last.get("trouble"),
              "slipped_mm": round(sum(x["slipped"] for x in last.get("lanes", [])), 1)}  # fmt: skip
    if done:
        usual = [c for c in done if not c["first_use"]] or done
        n = len(usual)
        mean = {k: sum(c[k] for c in usual) / n for k in ("change_s", "tower_s", "purged_mm3")}
        result["mean"] = {k: round(v, 1) for k, v in mean.items()} | {
            "total_s": round(mean["change_s"] + mean["tower_s"], 1),
            "purged_g": round(mean["purged_mm3"] * ABS_G_PER_MM3, 3)}  # fmt: skip
        result["mean_of"] = f"{n} changes" + (" to lanes used before" if n < len(done) else "")
        result["visible_bleed"] = sum(c["delta_e"] >= 2 for c in done)
        result["worst_delta_e"] = max(c["delta_e"] for c in done)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--printer", choices=designs(), default=designs()[0])
    parser.add_argument("--colors", type=int, default=2)
    parser.add_argument("--layers", type=int, default=4)
    parser.add_argument("--multiplier", type=float, default=1.0)
    parser.add_argument("--timeout", type=float, default=90, help="minutes of real time")
    parser.add_argument("--only-write", type=Path, help="write the G-code here and stop")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    if args.only_write:
        args.only_write.write_text(write(args.colors, args.layers, args.multiplier)[0], "utf-8")
        return 0
    stamp = datetime.datetime.now(datetime.UTC).strftime("%Y%m%d-%H%M%S")
    folder = ROOT / "local/results" / f"{stamp}-colors-{args.colors}"
    folder.mkdir(parents=True)
    result = run(args, folder)
    (folder / "result.json").write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8")
    for c in result.pop("changes"):
        print(json.dumps(c))
    print(json.dumps(result, indent=1))
    print(folder)
    return 0 if result["status"] == "complete" and result["changes_done"] == result["changes_planned"] else 1


if __name__ == "__main__":
    sys.exit(main())
