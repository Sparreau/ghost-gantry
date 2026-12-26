"""Make an OrcaSlicer preset for a simulated printer with an EMU, for up to ten filaments.

    uv run --no-project python emu/orca/preset.py [ten-color]

It starts from the preset that host/orca/make_preset.py makes for any simulated printer, and adds what
a filament changer with a cutter needs. The changes and their sources are in SETTINGS. Written to
`local/orca/`, for you to import (docs/emu.md, "OrcaSlicer"). This never touches OrcaSlicer's own folder.
"""

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "host/orca")]

from make_preset import make_preset, save  # noqa: E402
from printer import designs  # noqa: E402

# Happy Hare fills in the !words! when the file is uploaded, from the comments OrcaSlicer writes.
START = """\
MMU_START_SETUP INITIAL_TOOL={initial_tool} TOTAL_TOOLCHANGES=!total_toolchanges! \
REFERENCED_TOOLS=!referenced_tools! TOOL_COLORS=!colors! TOOL_TEMPS=!temperatures! \
TOOL_MATERIALS=!materials! FILAMENT_NAMES=!filament_names! PURGE_VOLUMES=!purge_volumes!
MMU_START_CHECK
PRINT_START HOTEND=[nozzle_temperature_initial_layer] BED=[bed_temperature_initial_layer_single] \
CHAMBER=[chamber_temperature]
MMU_START_LOAD_INITIAL_TOOL
SET_PRINT_STATS_INFO TOTAL_LAYER={total_layer_count}
"""
LAYER = "SET_PRINT_STATS_INFO CURRENT_LAYER={layer_num + 1}\n_MMU_UPDATE_HEIGHT\n"
SETTINGS = {
    # From the EMU's slicer guide (docs/emu.md, "OrcaSlicer").
    "machine_start_gcode": START,
    "machine_end_gcode": "MMU_END\nPRINT_END\n",
    "layer_change_gcode": LAYER,
    "change_filament_gcode": "T[next_extruder]\n",
    "single_extruder_multi_material": "1",
    "manual_filament_change": "0",
    "purge_in_prime_tower": "1",
    # The cutter makes the tip, so OrcaSlicer mustn't shape one, or move filament around itself.
    "enable_filament_ramming": "0",
    "high_current_on_filament_swap": "0",
    "cooling_tube_retraction": "0",
    "cooling_tube_length": "0",
    "parking_pos_retraction": "0",
    "extra_loading_move": "0",
    "retract_length_toolchange": ["0"],
    "retract_restart_extra_toolchange": ["0"],
}

SECONDS = 52  # for one change of filament, measured: docs/emu.md


def make(name: str, seconds: float = SECONDS) -> dict:
    """`seconds`: how long a change takes, for OrcaSlicer's time estimate."""
    # OrcaSlicer adds the three times up. Nobody can tell them apart in its preview.
    times = {"machine_unload_filament_time": "0", "machine_load_filament_time": "0",
             "machine_tool_change_time": f"{seconds:.0f}"}  # fmt: skip
    return dict(sorted((make_preset(name) | SETTINGS | times).items()))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", nargs="?", choices=designs(), default=designs()[0])
    parser.add_argument("--change-seconds", type=float, default=SECONDS)
    args = parser.parse_args()
    preset = make(args.printer, args.change_seconds)
    print(f"Wrote {save(preset)}\nSends to: {preset['print_host']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
