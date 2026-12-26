"""Make a `SIM <name>` printer preset for OrcaSlicer.

    uv run --no-project python host/orca/make_preset.py voron-24

It builds on OrcaSlicer's own `MyKlipper 0.4 nozzle`, and says only what differs: the plate, the
start and end, and the simulator's address. Written to `local/orca/`, for you to import; this never
touches OrcaSlicer's own folder. If you slice for a real Voron already, copy your own preset instead
and change its name and address: README.md in this folder has the steps.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from printer import ROOT, Printer, names  # noqa: E402


def make_preset(name: str) -> dict:
    """The simulator's address is Mainsail's, not Moonraker's, so the Device tab works."""
    printer = Printer.load(name)
    x, y = printer.orca["plate"]
    preset = {
        "type": "machine", "from": "User", "version": "2.3.0.0", "is_custom_defined": "0",
        "inherits": "MyKlipper 0.4 nozzle",
        "name": printer.sim_name, "printer_settings_id": printer.sim_name,
        "print_host": printer.mainsail_url.removeprefix("http://"),
        "printable_area": ["0x0", f"{x}x0", f"{x}x{y}", f"0x{y}"],
        "printable_height": str(printer.orca["height"]),
        # Direct drive: the extruder sits on the nozzle.
        "retraction_length": ["0.5"], "retraction_speed": ["30"],
        "machine_end_gcode": "PRINT_END\n",
    }  # fmt: skip
    if start := printer.orca["start"].strip():
        preset["machine_start_gcode"] = start + "\n"
    return dict(sorted(preset.items()))


def save(preset: dict) -> Path:
    target = ROOT / "local" / "orca" / f"{preset['name']}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(preset, indent="\t", ensure_ascii=False) + "\n"
    target.write_text(text, encoding="utf-8", newline="\n")
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    built = [name for name in names() if not Printer.load(name).design]
    parser.add_argument("printer", choices=built, help="ten-color has emu/orca/preset.py")
    preset = make_preset(parser.parse_args().printer)
    print(f"Wrote {save(preset)}\nSends to: {preset['print_host']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
