import shutil
import subprocess

import pytest

import klippercfg
import paths
import rules
import workshop


def rows(b, cat, cfg):
    return {(r["section"], r["option"]): r for r in rules.config_changes(b, cat, cfg)[0]}


def test_values_come_from_the_right_lines(cfg):
    assert cfg.get("extruder", "rotation_distance").value == "46.9"
    assert cfg.get("extruder", "rotation_distance").line == 121
    z = cfg.get("probe", "z_offset")  # in the SAVE_CONFIG block
    assert z.value == "-1.500" and z.saved
    assert cfg.get("quad_gantry_level", "gantry_corners").value.split() == ["-60,-10", "390,400"]


def test_board_swap_moves_every_pin_by_its_job(trial, cat, cfg):
    got = rows(trial(), cat, cfg)
    fan = got["fan", "pin"]
    assert (fan["from"], fan["to"], fan["line"]) == ("EBBCan:PB14", "EBBCan:PA1", 193)
    assert got["fan", "tachometer_pin"]["action"] == "remove"
    assert got["controller_fan controller_fan2", None]["action"] == "remove"
    assert got["temperature_sensor toolhead", None]["action"] == "remove"
    assert got["adxl345", "axes_map"]["to"] == "x,z,-y"
    assert ("heater_fan hotend_fan", "pin") not in got  # PA0 on both boards
    assert ("probe", "pin") not in got  # PB6 on both


def test_a_calibrated_value_is_kept(trial, cat, cfg):
    r = rows(trial(), cat, cfg)["extruder", "rotation_distance"]
    assert r["action"] == "check" and r["to"] == "46.9" and "keep it" in r["why"]


def test_an_orbiter_drops_the_gear_ratio(trial, cat, cfg):
    b = trial(swap={"adapter": "a4t-adapter-orbiter2-tap", "extruder": "orbiter-2", "board-mount": "a4t-board-mount-orbiter2"})
    assert not b.problems
    got = rows(b, cat, cfg)
    assert got["extruder", "gear_ratio"]["action"] == "remove"
    assert got["extruder", "rotation_distance"]["to"] == "4.69"
    assert got["tmc2209 extruder", "run_current"]["to"] == "0.85"


def test_the_printer_as_it_is_changes_nothing(printer, cat, cfg):
    changes, edits = rules.config_changes(printer, cat, cfg)
    assert not edits and {c["action"] for c in changes} <= {"check"}


def test_patched_config_uses_each_pin_once_and_only_pins_the_board_has(trial, cat, cfg, tmp_path):
    b = trial()
    _, edits = rules.config_changes(b, cat, cfg)
    for name, lines in klippercfg.apply(cfg, edits).items():
        (tmp_path / name).write_text("\n".join(lines) + "\n", encoding="utf-8")
    after = klippercfg.load(tmp_path / "printer.cfg")
    used = [pin for _, _, _, pin in after.pins("EBBCan")]
    assert len(used) == len(set(used))
    assert set(used) <= set(cat.parts["ebb36-v12"]["board"]["pins"].values())
    assert after.get("probe", "z_offset").value == "-1.500"
    assert after.get("fan", "kick_start_time").value == "0.5"


def test_git_accepts_the_patch(trial, cat, tmp_path):
    b = trial()
    _, patch = workshop.result(b, cat)
    _, prefix = workshop.config_of(b.entry)
    shutil.copytree(paths.ROOT / prefix, tmp_path / prefix)
    (tmp_path / "x.patch").write_text(patch, encoding="utf-8", newline="\n")
    run = ["git", "-c", "core.autocrlf=false", "apply", "--verbose", "x.patch"]
    done = subprocess.run(run, cwd=tmp_path, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    assert "pin: EBBCan:PA1" in (tmp_path / prefix / "printer.cfg").read_text(encoding="utf-8")


def test_macros_that_use_a_removed_sensor_are_listed(tmp_path):
    (tmp_path / "printer.cfg").write_text(
        "[filament_switch_sensor pre_sensor]\nswitch_pin: PB5\n\n[gcode_macro LOAD]\ngcode:\n"
        "    SET_FILAMENT_SENSOR SENSOR=pre_sensor ENABLE=0\n\n[gcode_macro OTHER]\ngcode:\n    M117 pre_sensors\n",
        encoding="utf-8",
    )
    cfg = klippercfg.load(tmp_path / "printer.cfg")
    found = rules._mentions(cfg, "filament_switch_sensor pre_sensor", set())
    assert [s.name for s in found if s.name.startswith("gcode")] == ["gcode_macro LOAD"]


def test_another_extruder_changes_the_gears_together(trial, cat, cfg):
    """The two numbers only make sense as a pair. Filament per motor turn: 5.21 mm on Galileo 2, 4.54 on BMG gears."""
    b = trial(swap={"extruder": "wristwatch-bmg-a4t"})
    got = rows(b, cat, cfg)
    ratio, distance = got["extruder", "gear_ratio"], got["extruder", "rotation_distance"]
    assert ratio["to"] == "50:10" and float(distance["to"]) == 22.6789511
    assert float(distance["to"]) / 5 == pytest.approx(4.54, abs=0.01)
    assert float(distance["from"]) / 5 > 2 * 4.54  # keeping the old distance would feed about half
