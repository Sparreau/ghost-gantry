# emu: the filament changer of SIM ten-color, and of any printer with an EMU

A tall Voron 2.4 (330x330x470) with an EMU, of 5 or 10 lanes. **A design: nobody has built it.** The facts, the choice of software and the results are in `docs/emu.md`.

| Path | What |
|---|---|
| `software.toml`, `software.lock.json` | Happy Hare, at one commit, with Git's hash of every file used |
| `fetch.py` | Downloads those files one by one into `local/src/` |
| `make_config.py` | Runs Happy Hare's own installer on `printers/<name>/changer.config` |
| `test_config.py` | Real Klipper and Happy Hare read the config, with 5 lanes and with 10 |
| `make_build.py` | Makes simd's build file from that config, so pins and boards are written down once. `host/sim.py` runs it |
| `test_build.py` | Every motor, heater, switch and sensor in the config is in the build file |
| `color_print.py` | Prints a small plate in 2 to 10 colors with a prime tower. Measures time, purge, waste and bleed |
| `can_load.py` | How full the simulated CAN bus is |
| `state.py` | Reads simd's live state, for those two |
| `orca/` | A preset for OrcaSlicer, and its flush volumes for ten sample colors |
| `make_toolhead.py`, `make_lanes.py` | Write the CAD assemblies of the toolhead and of the ten lanes |

```
uv run --no-project python emu/fetch.py
bash firmware/build.sh                # the boards' firmware, if it isn't built yet
uv run --no-project python emu/test_config.py
uv run --no-project python emu/test_build.py

uv run --no-project python host/sim.py up ten-color                   # DW_LANES=5: the first stage
uv run --no-project python emu/color_print.py --colors 10 --layers 2  # results in local/results/
uv run --no-project python host/sim.py stop ten-color
```

On a busy PC a print takes longer but still comes out the same, as simulated time waits for Klipper.
Twelve boards may then run at about half speed.
