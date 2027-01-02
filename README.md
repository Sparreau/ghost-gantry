<h1 align="center"><img src="brand/banner.png" alt="Ghost Gantry: a Voron 2.4 that isn't there, running the Klipper that is" width="100%"></h1>

https://github.com/user-attachments/assets/65ee4c09-a47a-43e6-9b80-b3983708a7b7

<p align="center"><em>Turn the sound on.</em></p>

Ghost Gantry simulates a 3D printer on your PC, down to its circuit boards, and shows it in a 3D workshop in
your browser. The software isn't simulated: it's the real Klipper, Moonraker and Mainsail, and the boards run
Klipper's own firmware code. Only the electronics around it and the machine itself are made up: motors, belts,
heaters, thermistors, a gantry that can sag, a Tap that gets pushed, and plastic, bead by bead.

So you can try a `printer.cfg`, a macro or a whole print, and see what happens, without a printer.

<p align="center"><img src="docs/images/vase.webp" alt="A time lapse of a vase being printed on the simulated printer" width="800"><br>
<em>Nothing was melted in the making of this vase. 1.2 million beads, shown in the page as Klipper laid them.</em></p>

<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/images/page.jpg" alt="The page: the printer on its bench, with its state and controls" width="100%"><br><b>A whole printer in your browser.</b> Fly around it, open it, look inside</td>
<td width="50%" align="center" valign="top"><img src="docs/images/nozzle.jpg" alt="Close-up of the nozzle over a print" width="100%"><br><b>Every bead.</b> Pause, rewind, and look from anywhere</td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/images/swap.jpg" alt="The panel with parts to swap" width="100%"><br><b>Swap parts.</b> Whether they fit, and what they change in your config</td>
<td width="50%" align="center" valign="top"><img src="docs/images/apart.jpg" alt="The toolhead taken apart" width="100%"><br><b>Take it apart</b> with a slider</td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/images/faults.jpg" alt="The list of things to break" width="100%"><br><b>Break it on purpose</b> and see what Klipper notices</td>
<td width="50%" align="center" valign="top"><img src="docs/images/compare.jpg" alt="A printed gear, colored by its distance from the STL" width="100%"><br><b>Hold a print against its STL</b> and see where they differ</td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/images/gears.jpg" alt="The extruder's gears, seen through its motor" width="100%"><br><b>See through it.</b> The extruder's gears turn as Klipper steps its motor</td>
<td width="50%" align="center" valign="top"><img src="docs/images/ten-color.jpg" alt="The ten-color printer with its filament changer" width="100%"><br><b>Ten colors,</b> with an EMU and Happy Hare</td>
</tr>
</table>

## What you can do with it

- **Print to it from OrcaSlicer**, or drop G-code into its Mainsail, and watch every bead go down.
- **Try a config change** before your printer does. Klipper reads it, homes, levels, probes and heats with it.
- **See a long print's result in minutes** with a quick look: a 14.3-hour print, 1.3 million beads, took
  2 min 42 s on a desktop PC.
- **Break things on purpose:** a clogged nozzle, a slipped belt, a dead heater, a loose thermistor, a print that comes
  off the bed. See what Klipper notices, and what it doesn't.
- **Swap parts** with one click each: toolhead, extruder, hotend mount, front idlers, carriage or cutter. See whether
  it fits, which lines of your config it changes, and what's only a guess.
- **Hold a print against its STL** and see where they differ.
- **Hear it.** The speaker button plays the motors and fans at their real pitch. How loud and harsh they sound is a guess.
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
| [Docker Desktop](https://www.docker.com/products/docker-desktop), or Docker Engine on Linux | Running, with about 15 GB of free disk. It's the only thing to install |
| Windows 10 or 11, Linux or macOS | Tried on Windows 11, Ubuntu 26.10 and macOS 27 on Apple silicon. Linux and macOS have their own commands, [below](#linux-and-macos) |
| Chrome or Edge, and a graphics card | The page needs WebGPU. It was built on an RTX 4070, and also tried on an Intel Arc A770; smaller cards can choose a lower quality |

## Start

Download this project (**Code > Download ZIP** on GitHub, and unpack it, or `git clone`), then double-click
**`start.cmd`**. Windows may ask first whether to run it, because it was downloaded.

The first time takes about 10 minutes on a fast PC: it downloads Klipper, Moonraker, Mainsail and the packages they
need, and builds the simulator and the boards' firmware. After that it takes seconds. Then it opens the page, at
`http://127.0.0.1:28000`, with **SIM voron-24** running. Its Mainsail is a click away on the page.

**The page starts without a printer in it**, and says so. The 3D models are made from CAD that the parts' makers
publish, and not all of them allow others to pass it on. Double-click **`get-models.cmd`**: it says what it would
download (about 390 MB), from whom and under which license, asks you, and makes the models. That takes about 30 minutes
after the download. Then reload the page.

Without the models or WebGPU, the page still lets you choose and start a simulator, open Mainsail to
print, change simulation settings and make a quick look. To view the print in 3D you need both.

### Run faster and check for collisions

Use **Simulation speed** on the printer panel to run at 1×, 2×, 4×, 8×, 12× or 16×. The adjacent
number shows the speed the PC achieved over the last three seconds. It can be lower on demanding
prints. This changes simulated time for everyone watching this printer. Playback controls on the
bottom bar still let you rewind and watch in slow motion independently.

**On collision** applies to the live simulator, including when the page is closed.

- **Warn** (default) shows the latest incident and keeps going. In the 3D view, choose **Inspect**
  to replay the contact while it is still in history.
- **Pause** freezes the simulator at the next frame. Choose **Resume simulation** to continue.
  The print stays paused across browser reloads.
- **Fail** requests an emergency stop from simulated Klipper. Restart Klipper before printing again.

Checks cover strikes against the bed or frame, approximate toolhead clearance above deposited plastic,
and sustained extrusion over an existing line at the same height. The head dimensions are estimates.
Plastic that drops from a parked nozzle while filament loads is not counted.
Intentional overlap can trigger alerts, and small contacts can be missed. A quick look records problems
without stopping. The settings reset when the simulator process restarts.

**`stop.cmd`** stops it all. Your G-code files and quick looks are kept.

### The other printers

`SIM ten-color` is a tall Voron 2.4 with a ten-lane [EMU](https://github.com/DW-Tas/EMU). It's a design: nobody has
built it. [docs/emu.md](docs/emu.md) says what the simulator found out about it. It's off at first, so it costs
nothing: choose it on the page and click **Start**. For its models, run this in PowerShell, in the project's folder:

```powershell
.\get-models.cmd ten-color
```

`SIM voron-250` is the same Voron 2.4 as `voron-24` in its smallest size, 250 mm. It's off at first too, and
`.\get-models.cmd voron-250` makes its frame.

### Print from OrcaSlicer

1. Download the preset for [SIM voron-24](http://127.0.0.1:28000/orca/SIM-voron-24.json) or
   [SIM ten-color](http://127.0.0.1:28000/orca/SIM-ten-color.json). The links work while Ghost Gantry runs.
2. In OrcaSlicer: **File > Import > Import Configs**, and pick that file.
3. Choose the printer, slice, and **Print**.

[host/orca/README.md](host/orca/README.md) has the details, and how to use your own printer's preset instead.

### Linux and macOS

On macOS, it was tried on Apple silicon with [Colima](https://github.com/abiosoft/colima), given 8 processors and 10 GB of
memory. Docker Desktop should do as well, but nobody has tried it there, nor a Mac with an Intel processor. On Apple
silicon everything is built for arm64, so nothing has to be emulated.

On Linux, Docker Engine is enough, but it needs its Compose and Buildx plugins, which many distributions package
separately. On Ubuntu, with Ubuntu's own Docker:

```
sudo apt install docker.io docker-compose-v2 docker-buildx
```

Your user has to be allowed to use Docker. If `docker info` says "permission denied", run `sudo usermod -aG docker $USER`,
then log out and in again. That gives your user as much power over this PC as root has.

Then, in a terminal, in the project's folder:

```
sh start.sh                                 # start, then open http://127.0.0.1:28000
docker compose build models && docker compose run --rm models    # the 3D models, as get-models.cmd does
docker compose down --remove-orphans        # stop
```

Wherever this page says `start.cmd`, run `sh start.sh`. For another printer's models, put its name at the end:
`docker compose run --rm models ten-color`. On Linux, the CAD and models in `local/` belong to root, so deleting them
takes `sudo`.

While the models are made, Docker may warn of "orphan containers". Those are the printers: ignore it, as the flag it
suggests would remove them.

## Update

Let a print finish first: an update ends it. Then get the new version, the same way that you got this one:

- **With Git:** run `git pull` in the project's folder. If you've changed a config here, run `git stash` before it and
  `git stash pop` after it, which puts your changes back.
- **From the ZIP:** download it again and unpack it into a new folder. From the old one, copy `local` (the 3D models),
  `.env` if you made one, and any printers of your own in `printers/`. If you changed a config that came with the
  project, copy your changes too.

Then run `start.cmd`. It rebuilds what changed, so it can take a few minutes. Your G-code files and quick looks are in
Docker, not in the folder, so they stay. If the page then says that a printer has no 3D models, run `get-models.cmd`
again: it only makes what's missing.

## Your own config

`printers/voron-24/config/` holds the config that's used: Voron's own for a 2.4 with an Octopus, set up for a 350 mm
machine with a Stealthburner, Clockwork 2, Tap and an EBB SB2209 on CAN. Change it, then run `start.cmd` again. **That
ends a print that's under way**; without a change, it doesn't. Each start of the printer copies the config again, so what you save in the simulator
doesn't come back into the folder. To keep that, download the file in Mainsail first.

If you change pins, boards or sensors, `printers/voron-24/build.toml` has to say so too: it's the list of what's wired
to what.

### Add a printer

A printer is a folder in `printers/`. The page, Mainsail, quick look and OrcaSlicer's preset all find it there.

1. Copy `printers/voron-24` and give the copy a name in lower-case letters, digits and hyphens, such as `my-voron`.
2. In its `build.toml` and `parts.toml`, change `voron-24` to that name in `name`, `printer`, `config` and `file`. Leave
   the parts' ids, such as `voron-24-frame`.
3. In its `host.toml`, change the `id`, `subnet`, `[ports]` and `[theme]` `color` to ones that no other printer has. The app
   doesn't need that, but the tools for work on the project do. `[page]` has its colors on the page.
4. Put your config in its `config/`, and run `start.cmd`.

**Its config can stay in a folder of its own on this PC.** Leave `config/` out of the printer's folder, and name the
other folder in a file called `.env` in this project's folder:

```
DW_CONFIGS=C:/my-configs
```

On Linux and macOS, that's a path such as `/home/me/my-configs`.

`my-voron` then gets the `.cfg` files in `C:/my-configs/my-voron/config/`. They're only read, never changed. A printer
with a `config/` of its own uses that one. Git ignores `.env`, so it stays on this PC.

All printers in the app run the Klipper version in `compose.yaml`.

To leave a printer out without deleting its folder, put its name in `printers/leave-out.txt`, one on each line.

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

For this you need more than Docker: on Windows, [Git for Windows](https://git-scm.com/download/win), whose Bash runs the
build scripts, [Node.js](https://nodejs.org) 24 or later, and [uv](https://docs.astral.sh/uv/), which gets Python too. Then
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

On Windows, run these in Git Bash. The second builds the boards' firmware, which the simulator's tests need. The page's are in `web/mock` (`npm ci`, then `npm test`), the catalog's in `tools/catalog`
(`uv run pytest`). `uv run --no-project python tests/run_test.py voron-24` prints a cube from start to end.
`uv run --no-project python tests/test_build_files.py` compares a printer's config with its
`build.toml`, pin by pin.

## License and credits

The code is under the [GNU GPL, version 3](LICENSE). Most of the printer's design, and all the software it runs, is
other people's work: [CREDITS.md](CREDITS.md) names them.

This is a hobby project. It isn't affiliated with or endorsed by Voron Design, Klipper, Moonraker, Mainsail or any
maker named here.
