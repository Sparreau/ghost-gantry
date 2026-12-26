"""Check the build file that `simd` runs for a printer with an EMU, against the config Klipper gets.

    uv run --no-project python emu/test_build.py

Seconds once emu/make_config.py has run; it needs Docker the first time.
"""

import copy
import sys
import tomllib
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import make_build  # noqa: E402
import make_config  # noqa: E402
from printer import Printer, designs  # noqa: E402

NAME = designs()[0]


class Build(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = {n: make_config.make(NAME, n) / "config" for n in (5, 10)}
        cls.build = {n: tomllib.loads(make_build.make(NAME, c)) for n, c in cls.config.items()}

    def test_one_board_and_one_motor_for_each_lane(self):
        for lanes, b in self.build.items():
            self.assertEqual(list(b["boards"])[:2], ["octopus", "toolhead"], "[mcu] comes first")
            self.assertEqual(len(b["boards"]), lanes + 2)
            uuids = [x["canbus_uuid"] for x in b["boards"].values() if "can" in x]
            self.assertEqual(len(set(uuids)), lanes + 1)
            motors = [m["name"] for m in b["machine"]["motors"] if m["drives"] == "lane"]
            self.assertEqual([x["motor"] for x in b["machine"]["changer"]["lanes"]], motors)
            self.assertEqual(len(motors), lanes)

    def test_every_device_reaches_its_own_part_of_the_machine(self):
        for b in self.build.values():
            for param in ("motor", "heater", "sensor", "fan", "switch", "reading"):
                used = [d["params"][param] for d in b["devices"] if param in d.get("params", {})]
                names = b["machine"][{"switch": "switches"}.get(param, f"{param}s")]
                self.assertEqual(sorted(used), list(range(len(names))), param)
            for d in b["devices"]:
                if d["name"].startswith(("entry", "exit")):
                    where = b["machine"]["switches"][d["params"]["switch"]]
                    self.assertEqual(f"unit0_gate{where['lane']}", d["pins"]["signal"].split(":")[0])

    def test_lane_switches_open_on_filament(self):
        """As the EMU's Happy Hare settings read them: `^PA1`, high with filament."""
        for d in self.build[10]["devices"]:
            if d["name"].startswith(("entry", "exit")):
                self.assertEqual(d["params"]["contact"], "nc")

    def test_a_pin_nobody_answers_is_refused(self):
        config = make_build.read(self.config[5])
        side = Printer.load(NAME).described
        for change, reason in [
            ({"servo cutter": {"pin": "toolhead:PB9"}}, "no device for"),
            ({"fan_generic extra": {"pin": "PA3", "max_power": "1.0"}}, "is used by"),
            ({"fan_generic extra": {"pin": "nowhere:PA3"}}, "no board"),
        ]:
            broken = copy.deepcopy(config) | change
            maker = make_build.Maker(broken, copy.deepcopy(side))
            with self.assertRaisesRegex(make_build.BuildError, reason):
                maker.run()
                maker.check_pins()


if __name__ == "__main__":
    unittest.main(verbosity=2)
