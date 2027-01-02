import pytest

import klippercfg as cfg


def test_includes_follow_the_declaring_file(tmp_path):
    for part in ("x", "y"):
        folder = tmp_path / part
        folder.mkdir()
        (folder / "axis.cfg").write_text(f"[stepper_{part}]\nstep_pin: P{part}\n")
        (folder / "load.cfg").write_text("[include ax*.cfg]\n")
    main = tmp_path / "printer.cfg"
    main.write_text("[include x/load.cfg]\n[include y/load.cfg]\n")
    config = cfg.load(main)
    pin = config.get("stepper_y", "step_pin")
    assert pin.file == "y/axis.cfg" and config.get("stepper_x", "step_pin").value == "Px"
    assert "b/config/y/axis.cfg" in cfg.patch(config, [cfg.replace_value(config, pin, "Py", "Pz")], "config")
    (tmp_path / "x/load.cfg").write_text("[include ../printer.cfg]\n")
    with pytest.raises(ValueError, match="Recursive"):
        cfg.load(main)
