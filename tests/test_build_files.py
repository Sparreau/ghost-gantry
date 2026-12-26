"""Check every `printers/<name>/build.toml` against that printer's config.

    uv run --no-project python tests/test_build_files.py [build.toml ...]

Every pin the config uses must be wired to the right kind of device, on the right board, and no
device may have a pin the config doesn't use. The simulated machine must have the config's own
directions, distances, endstops and calibration. No Docker needed. A real change to a printer
shows up here as a build file that no longer matches.
"""

import argparse
import re
import sys
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))

import prepare  # noqa: E402
from printer import Printer, config_folder, folder, names  # noqa: E402

STEPPER = {"step_pin": ("tmc2209", "step"), "dir_pin": ("tmc2209", "dir"),
           "enable_pin": ("tmc2209", "enable"), "endstop_pin": ("endstop", "signal")}  # fmt: skip
HEATER = {"heater_pin": ("heater", "pwm"), "sensor_pin": ("thermistor", "adc")}
FAN = {"pin": ("fan", "pwm"), "tachometer_pin": ("fan", "tachometer")}
SPI = {"cs_pin": "cs", "spi_software_sclk_pin": "sclk", "spi_software_mosi_pin": "mosi",
       "spi_software_miso_pin": "miso"}  # fmt: skip
# The first word of a section, its options that name pins, and the device each must go to.
WIRING = {
    "stepper": STEPPER,
    "extruder": STEPPER | HEATER,
    "heater_bed": HEATER,
    "tmc2209": {"uart_pin": ("tmc2209", "uart")},
    "adxl345": {k: ("adxl345", v) for k, v in SPI.items()},
    "probe": {"pin": ("tap", "signal")},
    "fan": FAN, "heater_fan": FAN, "controller_fan": FAN, "fan_generic": FAN,
    "filament_switch_sensor": {"switch_pin": ("filament_switch", "signal")},
    "temperature_sensor": {"sensor_pin": ("thermistor", "adc")},
    "neopixel": {"pin": ("neopixel", "data")},
    "output_pin": {"pin": (("light", "beeper"), "pwm")},
    "display": {k: ("uc1701", v) for k, v in SPI.items()}
    | {"a0_pin": ("uc1701", "a0"), "rst_pin": ("uc1701", "reset"),
       "encoder_pins": ("encoder", "ab"), "click_pin": ("button", "signal")},
}  # fmt: skip


def read_config(place: Path) -> dict[str, dict[str, str]]:
    """The whole config as Klipper merges it: includes in place, SAVE_CONFIG last."""
    files = prepare.read_tree(place)

    def text_of(path: str) -> str:
        return files[path].decode()

    def lines(path: str) -> list[str]:
        out = []
        for line in text_of(path).splitlines():
            include = re.match(r"\[include ([^\]]+)\]", line)
            out += lines(include[1].strip()) if include else [line]
        return out

    regular, _, saved = "\n".join(lines("printer.cfg")).partition(prepare.AUTOSAVE.decode())
    config = prepare.parse(regular)
    saved = "\n".join(line.removeprefix("#*#").removeprefix(" ") for line in saved.splitlines()[2:])
    config.read_dict(prepare.parse(saved))
    return {s: dict(config.items(s)) for s in config.sections()}


class Build:
    def __init__(self, path: Path):
        self.data = tomllib.loads(path.read_text(encoding="utf-8"))
        self.sim_name = self.data["printer"]["name"]
        self.name = self.sim_name.removeprefix("SIM ")
        self.folder = path.resolve().parent
        self.config = read_config(config_folder(self.name) if self.folder == folder(self.name).resolve() else self.folder / "config")
        self.devices = self.data["devices"]
        self.machine = self.data["machine"]

    def boards(self) -> dict[str, str]:
        """Klipper's name for each board, and the build file's: matched by id, never by name."""
        ids = {b.get("serial") or b["canbus_uuid"]: n for n, b in self.data["boards"].items()}
        found = {}
        for section, options in self.config.items():
            if section.split()[0] == "mcu":
                ident = options.get("serial") or options["canbus_uuid"]
                found[section.split()[-1]] = ids.get(ident, f"no board with id {ident}")
        return found

    def pins(self, text: str) -> list[tuple[str, bool]]:
        """Each pin in an option as `board:PIN`, and whether it's inverted."""
        aliases = dict(re.findall(r"(\w+)\s*=\s*(P\w+)", self.config["board_pins"]["aliases"]))
        out = []
        for pin in text.split(","):
            chip, _, name = pin.strip().lstrip("^~!").rpartition(":")
            board = self.boards().get(chip.strip() or "mcu", chip)
            out.append((f"{board}:{aliases.get(name.strip(), name.strip())}", "!" in pin))
        return out

    def wired(self) -> dict[str, tuple[dict, str]]:
        """Each pin's device and role. An encoder's two pins are one list, in order."""
        out = {}
        for device in self.devices:
            for role, pin in device["pins"].items():
                assert pin not in out, f"{pin} is used by {out[pin][0]['name']} and {device['name']}"
                out[pin] = (device, role)
        return out

    def in_config(self):
        """Every pin option: section, option, wanted device types, role and pin."""
        for section, options in self.config.items():
            kind = re.sub(r"_[xyz]\d?$", "", section.split()[0])
            wiring = WIRING.get(kind, {})
            for option, value in options.items():
                is_pin = option == "pin" or option.endswith(("_pin", "_pins"))
                if not is_pin or section.startswith("gcode_macro"):
                    continue
                if "virtual_endstop" in value:
                    continue
                if option not in wiring:
                    raise AssertionError(f"[{section}] {option}: no device is known for it")
                types, role = wiring[option]
                for i, (pin, _) in enumerate(self.pins(value)):
                    wanted = "ab"[i] if role == "ab" else role
                    yield section, option, (types,) if isinstance(types, str) else types, wanted, pin


class Checks:
    """Mixed into one TestCase for each printer, so a failure names its printer."""

    b: Build

    def test_names_and_boards(self):
        b = self.b
        self.assertTrue(b.sim_name.startswith("SIM "), b.sim_name)
        self.assertEqual(ROOT / b.data["printer"]["config"], b.folder / "config/printer.cfg")
        self.assertEqual(sorted(b.boards().values()), sorted(b.data["boards"]))
        self.assertEqual(b.boards()["mcu"], next(iter(b.data["boards"])), "[mcu] comes first")

    def test_every_pin_is_wired_to_the_right_device(self):
        b = self.b
        wired, seen, wrong = b.wired(), {}, []
        for section, option, types, role, pin in b.in_config():
            device, has = wired.get(pin, ({"type": "nothing", "name": "-"}, "-"))
            seen[pin] = section
            if device["type"] not in types or has != role:
                wrong.append(f"[{section}] {option} {pin}: wired to {device['type']} "
                             f"{device['name']} ({has}), not {' or '.join(types)} ({role})")  # fmt: skip
        self.assertEqual(wrong, [])
        # Nothing extra: a pin left over from another printer's file would show up here.
        chips = {pin for pin in wired if pin.endswith(":ADC_TEMPERATURE")}
        # But a display's buzzer is there even if the config leaves it out, as Voron's own does.
        unused = {pin for pin, (d, _) in wired.items() if d["type"] == "beeper"} - set(seen)
        self.assertEqual(set(wired) - chips - unused, set(seen))
        self.assertEqual({p.partition(":")[0] for p in chips}, set(b.data["boards"]))
        print(f"      {b.name}: {len(seen)} pins in the config, {len(b.devices)} devices")

    def test_devices_reach_the_right_part_of_the_machine(self):
        b = self.b
        wired, lists = b.wired(), b.machine
        links = {"tmc2209": ("motor", "motors"), "heater": ("heater", "heaters"),
                 "thermistor": ("sensor", "sensors"), "fan": ("fan", "fans"),
                 "endstop": ("switch", "switches"),
                 "filament_switch": ("switch", "switches")}  # fmt: skip
        for section, option, _, _, pin in b.in_config():
            device = wired[pin][0]
            if device["type"] in links:
                param, names = links[device["type"]]
                reached = lists[names][device["params"][param]]["name"]
                wanted = section.split()[-1]
                if device["type"] == "endstop":
                    wanted = f"{section[-1]}_endstop"
                self.assertEqual(reached, wanted, f"[{section}] {option}")
        tap = next(d for d in b.devices if d["type"] == "tap")
        self.assertEqual(lists["switches"][tap["params"]["switch"]]["kind"], "tap")
        for kind in ("motor", "heater", "fan", "sensor", "switch"):
            used = [d["params"][kind] for d in b.devices if kind in d.get("params", {})]
            self.assertEqual(sorted(used), list(range(len(used))), f"each {kind} once")

    def test_device_settings(self):
        b = self.b
        wired = b.wired()
        for section, option, _, _, pin in b.in_config():
            options, device = b.config[section], wired[pin][0]
            params = device.get("params", {})
            if device["type"] == "thermistor":
                self.assertEqual(params["sensor_type"], options["sensor_type"], section)
            if option == "tachometer_pin":
                self.assertEqual(params["tachometer_ppr"], int(options["tachometer_ppr"]))
            if device["type"] == "adxl345":
                self.assertEqual(params["axes_map"], options["axes_map"].replace(" ", ""))
            if device["type"] == "neopixel":
                self.assertEqual(params["color_order"], options["color_order"], section)
                # A config may drive a longer chain than there is.
                self.assertLessEqual(params["count"], int(options["chain_count"]))
            if device["type"] == "encoder":
                self.assertEqual(params["steps_per_detent"],
                                 int(options.get("encoder_steps_per_detent", 4)))  # fmt: skip

    def test_motors(self):
        b = self.b
        for motor in b.machine["motors"]:
            c = b.config[motor["name"]]
            gears = 1.0
            for pair in filter(None, c.get("gear_ratio", "").split(",")):
                a, _, z = pair.partition(":")
                gears *= float(a) / float(z)
            got = (motor["rotation_distance"], motor.get("gear_ratio", 1.0),
                   motor.get("full_steps", 200), motor["positive_dir_high"])  # fmt: skip
            want = (float(c["rotation_distance"]), gears,
                    int(c.get("full_steps_per_rotation", 200)),
                    not b.pins(c["dir_pin"])[0][1])  # fmt: skip
            self.assertEqual(got, want, motor["name"])

    def test_the_plate_is_the_one_in_the_model(self):
        b = self.b
        size = b.data["printer"]["structure"].removeprefix("voron24-")
        sizes = tomllib.loads((ROOT / "catalog/voron24/sizes.toml").read_text("utf-8"))["size"]
        plate = next(s for s in sizes if s["what"] == "Bed plate")["mm"][size]
        # The model's axes start at the plate's front-left corner.
        self.assertEqual(b.machine["bed"]["min"], [0.0, 0.0])
        self.assertEqual(b.machine["bed"]["max"], plate)

    def test_calibration(self):
        def numbers(text: str) -> list[float]:
            return [float(v) for v in re.split(r"[,\s]+", text.strip())]

        b = self.b
        c, m = b.config, b.machine
        for axis in "xy":
            switch = next(s for s in m["switches"] if s["name"] == f"{axis}_endstop")
            self.assertEqual(switch["at"], float(c[f"stepper_{axis}"]["position_endstop"]))
            low, high = m["frame"][axis]
            self.assertLess(low, float(c[f"stepper_{axis}"].get("position_min", 0)))
            self.assertGreater(high, float(c[f"stepper_{axis}"]["position_max"]))
        self.assertGreater(m["frame"]["z_top"], float(c["stepper_z"]["position_max"]))
        self.assertAlmostEqual(m["tap"]["trigger_mm"], -float(c["probe"]["z_offset"]))
        shaper = c["input_shaper"]
        self.assertEqual(m["resonance"]["hz"],
                         [float(shaper["shaper_freq_x"]), float(shaper["shaper_freq_y"])])  # fmt: skip
        self.assertEqual(sum(m["gantry"]["corners"], []),
                         numbers(c["quad_gantry_level"]["gantry_corners"]))  # fmt: skip
        self.assertEqual(m["filament"]["lag_s"], float(c["extruder"]["pressure_advance"]))
        if "mesh" not in m["bed"]:
            return
        mesh, saved = m["bed"]["mesh"], c["bed_mesh default"]
        self.assertEqual(sum(mesh["points"], []), numbers(saved["points"]))
        self.assertEqual(mesh["min"], [float(saved["min_x"]), float(saved["min_y"])])
        self.assertEqual(mesh["max"], [float(saved["max_x"]), float(saved["max_y"])])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("files", nargs="*", type=Path, help="default: every build.toml")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    for path in args.files or [*(folder(name) / "build.toml" for name in names() if not Printer.load(name).design), ROOT / "tests/fixtures/modded/build.toml"]:
        build = Build(path)
        name = build.name.replace("-", "_")
        globals()[name] = type(name, (Checks, unittest.TestCase), {"b": build, "maxDiff": None})
    unittest.main(argv=sys.argv[:1], verbosity=2)


if __name__ == "__main__":
    main()
