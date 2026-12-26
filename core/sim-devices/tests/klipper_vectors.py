"""Writes klipper_vectors.json: messages and numbers made by Klipper's own host code.

The tests check the devices against these, so they don't rest on our reading of the protocols.
Run it again only when the Klipper version changes:

    uv run --no-project python core/sim-devices/tests/klipper_vectors.py <klipper checkout> <config>

<config> is the printer.cfg whose driver settings to use. Only driver settings end up in the file.
"""

import configparser
import json
import subprocess
import sys
import types
from pathlib import Path

klipper, printer_cfg = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(klipper / "klippy"))
# These two need Klipper's compiled helper; none of the code used here does.
for name in ("mcu", "chelper"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["mcu"].MCU = object

from extras import led, neopixel, temperature_mcu, thermistor, tmc2209, tmc_uart  # noqa: E402,F401
from extras.display import font8x14, uc1701  # noqa: E402


class Anything:
    """Accepts any call; stands in for the parts of a printer that don't matter here."""

    def __getattr__(self, name):
        return Anything()

    def __call__(self, *args, **kwargs):
        return Anything()


class Config:
    """The parts of Klipper's ConfigWrapper that the driver code uses, on a real config file."""

    error = ValueError

    def __init__(self, parser, section):
        self.parser, self.section = parser, section

    def get_printer(self):
        printer = Anything()
        printer.lookup_object = lambda name, default=None: Pins() if name == "pins" else Anything()
        return printer

    def get_name(self):
        return self.section

    def has_section(self, section):
        return self.parser.has_section(section)

    def getsection(self, section):
        return Config(self.parser, section)

    def _get(self, key, default, convert):
        if self.parser.has_option(self.section, key):
            return convert(self.parser.get(self.section, key).split("#")[0].strip())
        return default

    def get(self, key, default=None, **kwargs):
        return self._get(key, default, str)

    def getint(self, key, default=None, **kwargs):
        return self._get(key, default, int)

    def getfloat(self, key, default=None, **kwargs):
        return self._get(key, default, float)

    def getboolean(self, key, default=None, **kwargs):
        return self._get(key, default, lambda text: text.lower() in ("true", "1", "yes"))

    def getchoice(self, key, choices, default=None, **kwargs):
        return choices[self._get(key, default, int)]

    def getlist(self, key, default=None, **kwargs):
        return self.getlists(key, default)

    def getlists(self, key, default=None, seps=(",",), parser=str, **kwargs):
        text = self._get(key, None, str)
        if text is None:
            return default
        rows = [tuple(parser(v.strip()) for v in row.split(seps[0])) for row in text.split(",")]
        return tuple(rows) if len(seps) > 1 else rows[0]


class Pins:
    error = ValueError

    def lookup_pin(self, desc, **kwargs):
        return {"chip": Anything(), "pin": desc, "pullup": 0}

    def register_chip(self, *args):
        pass


def tmc_vectors():
    parser = configparser.RawConfigParser(
        strict=False, inline_comment_prefixes=(";", "#"), delimiters=(":", "=")
    )
    parser.read(printer_cfg, encoding="utf-8")
    drivers = {}
    for section in parser.sections():
        if section.startswith("tmc2209 "):
            driver = tmc2209.TMC2209(Config(parser, section))
            driver.fields.set_field("dedge", 1)  # as `_handle_connect` does on STM32
            helper = driver.get_status.__self__.current_helper
            drivers[section.split()[1]] = {
                "registers": [
                    [name, driver.mcu_tmc.name_to_reg[name], value]
                    for name, value in driver.fields.registers.items()
                ],
                "run_amps": helper.get_current()[0],
                "microsteps": 256 >> driver.fields.get_field("mres"),
            }
    uart = object.__new__(tmc_uart.MCU_TMC_uart_bitbang)
    messages = []
    for address in (0, 3):
        for register, value in ((0x00, 0xC0), (0x6C, 0x33038053), (0x10, 0x00081C1C)):
            messages.append({
                "address": address,
                "register": register,
                "value": value,
                "write": uart._encode_write(0xF5, address, register | 0x80, value).hex(),
                "read": uart._encode_read(0xF5, address, register).hex(),
                "reply": uart._encode_write(0x05, 0xFF, register, value).hex(),
            })  # fmt: skip
    return {"drivers": drivers, "messages": messages}


def thermistor_vectors():
    made = thermistor.Thermistor(4700.0, 0.0)
    made.setup_coefficients(25.0, 100000.0, 150.0, 1770.0, 250.0, 230.0)
    return [[t, made.calc_adc(t)] for t in (-20, 0, 10, 22.5, 25, 60, 100, 130, 150, 250, 280, 300)]


def mcu_temperature_vectors(words):
    """Klipper's `base` and `slope` for each chip, given the calibration words."""
    result = {}
    for chip in ("stm32f4", "stm32g0"):
        reader = object.__new__(temperature_mcu.PrinterTemperatureMCU)
        asked = []

        def read16(address, asked=asked):
            asked.append(address)
            return words[address]

        reader.read16 = read16
        getattr(reader, "config_" + chip)()
        result[chip] = {
            "addresses": asked,
            "base": reader.base_temperature,
            "slope": reader.slope,
        }
    return result


def display_vectors():
    sent = []
    screen = object.__new__(uc1701.UC1701)
    bus = types.SimpleNamespace(
        send=lambda data, is_data=False: sent.append([is_data, bytes(data).hex()])
    )
    uc1701.DisplayBase.__init__(screen, bus)
    screen.contrast = 63
    screen.reset = Anything()
    screen.init()
    lines = ["SIM voron-24", "0123456789ABCDEF", "", "   gjpqy {}~"]
    for y, line in enumerate(lines):
        screen.write_text(0, y, line.encode())
    screen.flush()
    # What a person should see, straight from the font's rows.
    rows = [bytearray(16) for _ in range(64)]
    for y, line in enumerate(lines):
        for x, char in enumerate(line.encode()):
            for row in range(16):
                rows[y * 16 + row][x] = bytearray(font8x14.VGA_FONT[char])[row]
    return {"sent": sent, "picture": b"".join(rows).hex()}


def neopixel_vectors():
    result = []
    for order, colors in (
        ("GRBW", [(1.0, 0.0, 0.0, 0.0), (0.8, 0.35, 0.0, 0.0), (0.01, 0.02, 0.5, 0.1)]),
        ("RGB", [(0.5, 1.0, 0.5, 0.0), (0.0, 0.25, 1.0, 0.0), (1.0, 0.0, 0.0, 0.0)] + [(0.5, 0.5, 0.5, 0.0)] * 57),
    ):  # fmt: skip
        chain = object.__new__(neopixel.PrinterNeoPixel)
        indexes = [(i, "RGBW".index(c)) for i in range(len(colors)) for c in order]
        chain.color_map = list(enumerate(indexes))
        chain.color_data = bytearray(len(indexes))
        chain.update_color_data(colors)
        result.append({
            "order": order,
            "colors": [[int(c * 255.0 + 0.5) for c in color] for color in colors],
            "data": chain.color_data.hex(),
        })  # fmt: skip
    return result


commit = subprocess.run(
    ["git", "-C", str(klipper), "rev-parse", "HEAD"], capture_output=True, text=True, check=True
).stdout.strip()
# The words sim-devices exports, in `thermal.rs`.
calibration = {0x1FFF7A2C: 959, 0x1FFF7A2E: 1207, 0x1FFF75A8: 1037, 0x1FFF75CA: 1379}
vectors = {
    "klipper": commit,
    "tmc": tmc_vectors(),
    "thermistor": thermistor_vectors(),
    "mcu_temperature": mcu_temperature_vectors(calibration),
    "display": display_vectors(),
    "neopixel": neopixel_vectors(),
}
out = Path(__file__).with_suffix(".json")
out.write_text(json.dumps(vectors, indent=1) + "\n", encoding="utf-8", newline="\n")
print(f"{out}: {out.stat().st_size} bytes")
