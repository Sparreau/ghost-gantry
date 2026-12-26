# Ghost Gantry

**A Voron 2.4 that isn't there, running the Klipper that is.**

Ghost Gantry simulates a 3D printer on your PC, down to its circuit boards, and shows it in a 3D workshop in
your browser. The software isn't simulated: it's the real Klipper, Moonraker and Mainsail, and the boards run
Klipper's own firmware code. Only the electronics around it and the machine itself are made up: motors, belts,
heaters, thermistors, a gantry that can sag, a Tap that gets pushed, and plastic, bead by bead.

So you can try a `printer.cfg`, a macro or a whole print, and see what happens, without a printer.

## What you can do with it

- **Print to it from OrcaSlicer**, or drop G-code into its Mainsail, and watch every bead go down.
- **Try a config change** before your printer does. Klipper reads it, homes, levels, probes and heats with it.
- **See a long print's result in minutes** with a quick look: a 14.3-hour print, 1.3 million beads, took
  2 min 42 s on a desktop PC.
- **Break things on purpose:** a clogged nozzle, a slipped belt, a dead heater, a loose thermistor, a print that comes
  off the bed. See what Klipper notices, and what it doesn't.
- **Swap parts:** what an A4T toolhead or another extruder changes, which lines of your config it needs, and whether
  it fits.
- **Hold a print against its STL** and see where they differ.
- **Watch a ten-color printer** change filament with an EMU and Happy Hare.

## What it can't tell you

- **How your own printer behaves.** The numbers for heat, flow, stiffness and wear are examples for a usual Voron,
  not measurements of yours. [core/sim-machine/README.md](core/sim-machine/README.md) says where each comes from.
- **Whether a print will stick, warp or be strong.** Warping, curling and layers bonding aren't simulated.
- **Whether a config is safe.** That Klipper accepts it here doesn't mean that your wiring matches it. Check pins,
  heaters and thermistors at the printer, as always.
- Fit and clearances come from published CAD, good to a few tenths of a millimeter. Measure before you print parts.

## What you need

| | |
|---|---|
| [Docker Desktop](https://www.docker.com/products/docker-desktop) | Running, with about 15 GB of free disk. It's the only thing to install |
| Windows 10 or 11 | Only tried on Windows 11. Everything runs in Docker, so Linux and macOS may work with the commands [below](#linux-and-macos), but nobody has tried |
| Chrome or Edge, and a graphics card | The page needs WebGPU. It was built on an RTX 4070; smaller cards can choose a lower quality |

## Start

Download this project (**Code > Download ZIP** on GitHub, and unpack it, or `git clone`), then double-click
**`start.cmd`**. Windows may ask first whether to run it, because it was downloaded.

The first time takes about 10 minutes on a fast PC: it downloads Klipper, Moonraker, Mainsail and the packages they
need, and builds the simulator and the boards' firmware. After that it takes seconds. Then it opens the page, at
`http://127.0.0.1:28000`, with **SIM voron-24** running. Its Mainsail is a click away on the page.

**The page starts without a printer in it**, and says so. The 3D models are made from CAD that the parts' makers
publish, and not all of them allow others to pass it on. Double-click **`get-models.cmd`**: it says what it would
download (about 300 MB), from whom and under which license, asks you, and makes the models. That takes about 15 minutes
after the download. Then reload the page.

Everything else works without the models: Mainsail, printing and quick looks.

**`stop.cmd`** stops it all. Your G-code files and quick looks are kept.

### The other printer

`SIM ten-color` is a tall Voron 2.4 with a ten-lane [EMU](https://github.com/DW-Tas/EMU). It's a design: nobody has
built it. [docs/emu.md](docs/emu.md) says what the simulator found out about it. It's off at first, so it costs
nothing: choose it on the page and click **Start**. For its models, run this in PowerShell, in the project's folder:

```powershell
.\get-models.cmd ten-color
```

### Print from OrcaSlicer

1. Download the preset for [SIM voron-24](http://127.0.0.1:28000/orca/SIM-voron-24.json) or
   [SIM ten-color](http://127.0.0.1:28000/orca/SIM-ten-color.json). The links work while Ghost Gantry runs.
2. In OrcaSlicer: **File > Import > Import Configs**, and pick that file.
3. Choose the printer, slice, and **Print**.

[host/orca/README.md](host/orca/README.md) has the details, and how to use your own printer's preset instead.

### Linux and macOS

Nobody has tried these yet. In a terminal, in the project's folder:

```
export BUILDX_NO_DEFAULT_ATTESTATIONS=1    # so that starting again doesn't end a print
docker compose up -d --build --wait         # start, then open http://127.0.0.1:28000
docker compose build models && docker compose run --rm models
docker compose down                         # stop
```

## Your own config

`printers/voron-24/config/` holds the config that's used: Voron's own for a 2.4 with an Octopus, set up for a 350 mm
machine with a Stealthburner, Clockwork 2, Tap and an EBB SB2209 on CAN. Change it, then run `start.cmd` again. **That
ends a print that's under way**; without a change, it doesn't. Each start of the printer copies the config again, so what you save in the simulator
doesn't come back into the folder. To keep that, download the file in Mainsail first.

If you change pins, boards or sensors, `printers/voron-24/build.toml` has to say so too: it's the list of what's wired
to what.

**Don't put a real printer's `moonraker.conf`, keys or passwords in this folder.** The simulator doesn't need them.

## Is it safe to run?

Only your own PC can reach it, and the simulated printers can't reach anything else: not the internet, your home
network or a real printer. Nothing in this project holds a real printer's address.

## More

- **How it all fits together:** [docs/architecture.md](docs/architecture.md)
- **Quick look, and the boards' firmware:** [firmware/README.md](firmware/README.md)
- **The physics, and what's a guess:** [core/sim-machine/README.md](core/sim-machine/README.md)
- **Which part fits which printer:** [tools/catalog/README.md](tools/catalog/README.md)

## Change the project itself

For this you need more than Docker: [Git for Windows](https://git-scm.com/download/win), whose Bash runs the build
scripts, [Node.js](https://nodejs.org) 24 or later, and [uv](https://docs.astral.sh/uv/), which gets Python too. Then
each printer and the page can run on their own, beside the app. [host/README.md](host/README.md) says how:

```powershell
uv run --no-project python host/workshop.py start voron-24
```

The tests:

```
uv run --no-project --with pytest pytest tests
bash firmware/build.sh
bash tools/rust.sh cargo test --release --workspace
```

Run these in Git Bash. The second builds the boards' firmware, which the simulator's tests need. The page's are in `web/mock` (`npm ci`, then `npm test`), the catalog's in `tools/catalog`
(`uv run pytest`). `uv run --no-project python tests/run_test.py voron-24` prints a cube from start to end.
`uv run --no-project --with pytest pytest tests/test_build_files.py` compares a printer's config with its
`build.toml`, pin by pin.

## License and credits

The code is under the [GNU GPL, version 3](LICENSE). Most of the printer's design, and all the software it runs, is
other people's work: [CREDITS.md](CREDITS.md) names them.

This is a hobby project. It isn't affiliated with or endorsed by Voron Design, Klipper, Moonraker, Mainsail or any
maker named here.
