"""Make the build file `simd` runs for a printer with an EMU, from its config and `machine.toml`.

    uv run --no-project python emu/make_build.py [ten-color] [--lanes 5|10]

Boards, pins, directions and distances are read off the config that Klipper gets, so the simulated
wiring can't differ from it. A section with a pin that no device is known for is an error.
"""

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "host"), str(ROOT / "emu")]

import make_config  # noqa: E402
import prepare  # noqa: E402
from printer import Printer, designs  # noqa: E402

LANE_FIRMWARE = "v0.14.0-stm32g0b1xx-slb"
AXES = {"stepper_x": "a", "stepper_y": "b", "stepper_z": "z0", "stepper_z1": "z1",
        "stepper_z2": "z2", "stepper_z3": "z3", "extruder": "extruder"}  # fmt: skip
# What a thermistor measures, by the section it's in.
PLACES = {"extruder": "nozzle", "heater_bed": "bed", "chamber": "chamber"}
FANS = {"fan": ("part", 110.0), "hotend_fan": ("hotend", 200.0), "electronics_fan": ("electronics", 60.0)}
NOISE = {"extruder": 5.0, "heater_bed": 0.6, "chamber": 0.6}  # examples


class BuildError(Exception):
    pass


def read(folder: Path) -> dict[str, dict[str, str]]:
    """The config with its includes, as sections of options."""
    def lines(path: Path) -> list[str]:
        out = []
        for line in path.read_text(encoding="utf-8").splitlines():
            include = re.match(r"\[include ([^\]]+)\]", line)
            for file in sorted(folder.glob(include[1].strip())) if include else []:
                out += lines(file)
            if not include:
                out.append(line)
        return out

    config = prepare.parse("\n".join(lines(folder / "printer.cfg")))
    return {s: dict(config.items(s)) for s in config.sections()}


def toml(value) -> str:
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{k} = {toml(v)}" for k, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(map(toml, value)) + "]"
    return json.dumps(value, ensure_ascii=False)


class Maker:
    def __init__(self, config: dict, side: dict):
        self.config, self.side = config, side
        self.devices, self.used = [], {}  # `used`: each pin's device
        self.lists = {k: [] for k in ("motors", "heaters", "sensors", "fans", "switches", "readings")}
        self.boards = {}
        # [mcu] first, then the toolhead, then the lanes.
        for section in sorted(config, key=lambda s: (s != "mcu", s != "mcu toolhead")):
            if re.fullmatch(r"mcu( .+)?", section):
                self.boards[section.removeprefix("mcu").strip() or "octopus"] = config[section]

    def pin(self, text: str) -> str:
        board, _, pin = text.strip().lstrip("^~!").rpartition(":")
        board = board.strip() or "octopus"
        if board not in self.boards:
            raise BuildError(f"no board {board!r} for pin {text!r}")
        return f"{board}:{pin.strip()}"

    def add(self, kind: str, name: str, pins: dict, **params) -> None:
        for role, pin in pins.items():
            if pin in self.used and not pin.endswith("ADC_TEMPERATURE"):
                raise BuildError(f"{pin} is used by {self.used[pin]} and {name}")
            self.used[pin] = name
        device = {"type": kind, "name": name, "pins": pins}
        self.devices.append(device | ({"params": params} if params else {}))

    def item(self, which: str, **entry) -> int:
        self.lists[which].append(entry)
        return len(self.lists[which]) - 1

    # Each takes a section's options and its name without the first word.

    def motor(self, section: str, name: str, drives: str) -> None:
        o = self.config[section]
        shared = self.config["mmu_stepper unit0_gear"] if drives == "lane" else {}
        tmc = self.config[f"tmc2209 {section}"]
        gears = 1.0
        for pair in filter(None, (o | shared).get("gear_ratio", "").split(",")):
            a, _, b = pair.partition(":")
            gears *= float(a) / float(b)
        i = self.item("motors", name=name, drives=drives, positive_dir_high="!" not in o["dir_pin"],
                      rotation_distance=float((shared | o)["rotation_distance"]), gear_ratio=gears)  # fmt: skip
        pins = {role: self.pin(o[f"{role}_pin"]) for role in ("step", "dir", "enable")}
        self.add("tmc2209", name, pins | {"uart": self.pin(tmc["uart_pin"])}, motor=i)

    def thermistor(self, o: dict, name: str) -> None:
        if name not in PLACES:
            raise BuildError(f"what does thermistor {name!r} measure?")
        i = self.item("sensors", name=name, at=PLACES[name])
        self.add("thermistor", f"{name}_thermistor", {"adc": self.pin(o["sensor_pin"])},
                 sensor=i, sensor_type=o["sensor_type"], noise=NOISE[name])  # fmt: skip

    def chip_sensor(self, o: dict, name: str) -> None:
        board = o.get("sensor_mcu", "mcu").replace("mcu", "octopus") if "sensor_mcu" not in o else o["sensor_mcu"]
        chip = "stm32f446xx" if board == "octopus" else "stm32g0b1xx"
        # GUESS: a lane's board runs 12 degrees over the room.
        place = {"octopus": ("electronics", 0.0), "toolhead": ("toolhead", 0.0)}.get(board, ("room", 12.0))
        i = self.item("sensors", name=name, at=place[0], noise_c=0.08, offset_c=place[1])
        self.add("mcu_temperature", f"{name}_chip", {"adc": f"{board}:ADC_TEMPERATURE"},
                 sensor=i, chip=chip)  # fmt: skip

    def fan(self, o: dict, name: str) -> None:
        cools, rps = FANS.get(name, ("nothing", 150.0))
        i = self.item("fans", name=name, cools=cools, max_rps=rps)
        self.add("fan", name, {"pwm": self.pin(o["pin"])}, fan=i)

    def run(self) -> None:
        for section, o in self.config.items():
            kind, _, name = section.partition(" ")
            if section in AXES:
                self.motor(section, section, AXES[section])
            if kind == "mmu_stepper":
                self.motor(section, name, "lane")
            if section in ("extruder", "heater_bed"):
                heats = "nozzle" if section == "extruder" else "bed"
                i = self.item("heaters", name=section, heats=heats,
                              power_w=114.0 if heats == "nozzle" else 1074.0)  # fmt: skip
                self.add("heater", f"{section}_heater", {"pwm": self.pin(o["heater_pin"])}, heater=i)
                self.thermistor(o, section)
            if kind.startswith("stepper_") and "virtual_endstop" not in o.get("endstop_pin", "virtual_endstop"):
                axis = kind[-1]
                i = self.item("switches", name=f"{axis}_endstop", kind="axis_max", axis=axis,
                              at=float(o["position_endstop"]))  # fmt: skip
                self.add("endstop", f"endstop_{axis}", {"signal": self.pin(o["endstop_pin"])}, switch=i)
            if kind == "probe":
                i = self.item("switches", name="probe", kind="tap")
                self.add("tap", "probe", {"signal": self.pin(o["pin"])}, switch=i)
            if kind == "adxl345":
                pins = {"cs": o["cs_pin"], "sclk": o["spi_software_sclk_pin"],
                        "mosi": o["spi_software_mosi_pin"], "miso": o["spi_software_miso_pin"]}  # fmt: skip
                self.add("adxl345", "adxl345", {k: self.pin(v) for k, v in pins.items()},
                         axes_map=o["axes_map"].replace(" ", ""))  # fmt: skip
            if kind in ("fan", "heater_fan", "controller_fan", "fan_generic"):
                self.fan(o, name or kind)
            if kind == "neopixel":
                self.add("neopixel", name, {"data": self.pin(o["pin"])},
                         count=int(o["chain_count"]), color_order=o["color_order"])  # fmt: skip
            if kind == "gcode_button" and o["pin"].count("unit0_gate"):
                self.add("button", name, {"signal": self.pin(o["pin"])})
            if kind == "temperature_sensor":
                self.temperature(o, name)
            if kind == "mmu_sensors":
                self.lane_switches(o)
            if kind == "mmu_buffer":
                i = self.item("readings", name="buffer", kind="buffer")
                self.add("slider", "buffer", {"adc": self.pin(o["analog_pin"])}, reading=i,
                         at_zero=float(o["analog_max_tension"]),
                         at_one=float(o["analog_max_compression"]), noise=2.0)  # fmt: skip

    def temperature(self, o: dict, name: str) -> None:
        if o["sensor_type"] == "temperature_mcu":
            self.chip_sensor(o, name)
        elif o["sensor_type"] == "AHT2X":
            i = self.item("sensors", name=name, at="room")
            lane = int(name.rpartition("Env")[2])
            pins = {"scl": self.pin(o["i2c_software_scl_pin"]), "sda": self.pin(o["i2c_software_sda_pin"])}
            self.add("aht20", name, pins, sensor=i, humidity=12.0 + (lane * 3) % 7)
        else:
            self.thermistor(o, name)

    def lane_switches(self, o: dict) -> None:
        for option, pin in o.items():
            found = re.fullmatch(r"mmu_(entry|exit)_switch_pin_(\d+)", option)
            if found and pin:
                where, lane = found[1], int(found[2])
                i = self.item("switches", name=f"{where}{lane}", kind=f"lane_{where}", lane=lane)
                # Klipper takes a high pin as filament. Without a `!`, the switch opens on filament.
                self.add("switch", f"{where}{lane}", {"signal": self.pin(pin)}, switch=i,
                         contact="no" if "!" in pin else "nc", to="ground", board_pull="none")  # fmt: skip

    def check_pins(self) -> None:
        """Every pin that a used section names must have found its device."""
        missing = []
        for section, options in self.config.items():
            if section.startswith("gcode_macro"):
                continue
            for option, value in options.items():
                pin = value.strip()
                if not (option == "pin" or "_pin" in option) or not pin or "virtual" in pin:
                    continue
                if self.pin(pin) not in self.used:
                    missing.append(f"[{section}] {option} {pin}")
        if missing:
            raise BuildError("no device for " + ", ".join(missing))

    def text(self, printer: Printer) -> str:
        side = self.side
        changer = side["machine"]["changer"]
        lanes = [m["name"] for m in self.lists["motors"] if m["drives"] == "lane"]
        near, pitch = changer.pop("lane_tube_mm"), changer.pop("lane_pitch_mm")
        changer["lanes"] = [
            {"motor": motor, "tube_mm": near + pitch * abs(i - (len(lanes) - 1) / 2),
             "spool": {k: spool[k] for k in ("material", "color")}}
            for i, (motor, spool) in enumerate(zip(lanes, side["spools"], strict=False))]  # fmt: skip
        out = [f"# Made by emu/make_build.py. Change printers/{printer.name}/, not this.", ""]
        out += ["devices = [", *(f"  {toml(d)}," for d in self.devices), "]", ""]
        out += ["[printer]", *(f"{k} = {toml(v)}" for k, v in side["printer"].items()), ""]
        for name, o in self.boards.items():
            out.append(f"[boards.{name}]")
            if "serial" in o:
                out += [f"firmware = {toml(printer.dictionaries['mcu'])}", f"serial = {toml(o['serial'])}",
                        'links = ["/run/dw/mcu"]']  # fmt: skip
            else:
                firmware = printer.dictionaries.get(name, LANE_FIRMWARE)
                out += [f"firmware = {toml(firmware)}", 'can = "can0"',
                        f"canbus_uuid = {toml(o['canbus_uuid'])}", "bitrate = 1000000"]  # fmt: skip
            out.append("")
        out.append("[machine]")
        for key, value in side["machine"].items():
            out.append(f"{key} = {toml(value)}")
        for name, items in self.lists.items():
            out += [f"{name} = [", *(f"  {toml(i)}," for i in items), "]"]
        return "\n".join(out) + "\n"


def make(name: str, config: Path) -> str:
    printer = Printer.load(name)
    maker = Maker(read(config), printer.described)
    maker.run()
    maker.check_pins()
    return maker.text(printer)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("printer", nargs="?", choices=designs(), default=designs()[0])
    parser.add_argument("--lanes", type=int, default=10)
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    try:
        print(make(args.printer, make_config.make(args.printer, args.lanes) / "config"), end="")
    except (BuildError, make_config.ConfigError) as e:
        print(f"Can't make the build file: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
