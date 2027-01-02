# Architecture: how the pieces meet

What each program does, and what they say to each other. If you change one side of something described
here, change this file too.

## The app

What `start.cmd` runs (`compose.yaml`, and `local/printers.yaml`, which it writes): containers named `ghost-gantry-*`, all built from `docker/Dockerfile`, with one
address, `http://127.0.0.1:28000`.

| Container | What it is |
|---|---|
| `web` | The page, Mainsail for each printer, and the one way in: `web/server/serve.ts` passes everything else on |
| `voron-24`, `voron-250`, `ten-color`: one for each folder in `printers/` | `simd`, Klipper and Moonraker in one container, looked after by `docker/run.py`. On or off, and that's kept |
| `quicklook` | Quick look, one at a time (`firmware/quicklook/inside.py`) |
| `models` | Only when asked: `get-models.cmd` makes the 3D models in `local/models/` |

- The configs are made ready while the images are built (`docker/bake.py`), so a config that can't be used stops the
  build, and what's running goes on. It also writes `printers.json`, from which the page, Mainsail and quick look know
  the printers.
- `web/server/serve.ts` has no login. It answers only for its own address, and lets only its own page, or a program
  that isn't a browser, reach a printer.
- The printers' network is internal: there's no way out of it.

The rest of this file is about running the parts one by one, for work on the project. What `simd`, Klipper and the page
say to each other is the same in both.

## Processes

| Process | Runs |
|---|---|
| `simd` (Rust) | Every board's firmware, the devices and the machine, on one clock |
| Klipper host + Moonraker | The exact versions in the printer's `host.toml` |
| Mainsail | Static files behind nginx |
| Web page, development | Vite |

Each simulated printer has its own set of the first three, so several can run at once. Ports, all on
127.0.0.1:

| Printer | `simd`: state and control | Moonraker | Mainsail | Containers |
|---|---|---|---|---|
| `SIM voron-24` | 28200 | 27125 | 28080 | `gg-v24-*` |
| `SIM ten-color` (a design) | 28220 | 27127 | 28082 | `gg-ten-*` |
| `SIM voron-250` | 28240 | 27129 | 28084 | `gg-v250-*` |

The web page in development: 28100 beads bench, 28101 scene, 28104 compare demo, 28112 CAD preview.

`simd` and the Klipper host share one network and the `/run/dw` volume, where `simd` puts the boards'
serial ports and CAN buses. Neither needs extra rights, or CAN support in Linux's kernel.

## One clock

- Time is `Ns`: unsigned 64-bit nanoseconds since the simulator started.
- `simd` owns it. Each firmware build is a shared library with its own globals, run on its own
  thread, but **only one thread runs at a time**: the scheduler hands a baton to whichever
  board or device has the earliest next event. No sleeping, no locks held across the baton.
- A board's tick count is computed from `Ns` and its clock speed (180 MHz F446, 64 MHz G0B1).
  Reading the clock inside a busy-wait advances that board by a small step so loops end.
- Simulated time follows real time at the requested rate (1× by default). If the program or Klipper
  stalls, simulated time pauses, makes up for at most 250 ms by running faster, then continues at
  the requested rate. A live rate change or a resume reanchors the wall clock at the current
  simulated instant, so time spent inspecting a collision never becomes work to catch up on.
- Pin changes and steps are stamped with the time the firmware scheduled them for, not the time
  the PC got round to it.
- Inputs are pulled: when firmware reads a pin or ADC at time `t`, the machine is asked for its
  true value at `t`. Nothing is sent as a delayed message.
- **Klipper's host is on this clock too.** Pausing only the boards isn't enough: Klipper follows
  their clocks with Linux's, so after a pause it misjudges both and homing with two boards fails
  ("Communication timeout during homing"). `firmware/hostclock/dw_hostclock.c`, preloaded into
  Klipper's process, gives it simulated time instead, from the page `simd` keeps at
  `/run/dw/clock`. Klipper itself isn't changed.
- **Simulated time waits for Klipper.** While any of Klipper's threads works, time stands still,
  however long it takes and however many boards there are. Otherwise a thread that Linux wakes
  15 ms late trips the same 25 ms timeout, and a busy main thread sends its steps too late. So
  **`simd` must never wait for Klipper or Moonraker in its main loop**: use another thread.
- Messages take the time they'd take: CAN frames cross at the bus's speed, because Klipper
  subtracts that time when it works out a board's clock. USB counts as instant, as Klipper has it.

## Rust crates (`core/`)

| Crate | Contents |
|---|---|
| `sim-types` | Time, pins, the `Device` and `World` traits. No logic |
| `sim-boards` | Loads firmware libraries, scheduler, virtual serial and CAN |
| `sim-devices` | TMC2209, ADXL345, thermistors, displays, LEDs, fans, switches |
| `sim-machine` | Motion, gantry tilt, Tap, heat, filament, beads. Implements `World` |
| `simd` | The program: reads a build file, wires it all together, serves port 28200 |

Devices know wires and protocols. The machine knows physics. Neither knows about Klipper.

## Virtual board (`firmware/`)

- `firmware/board/` is a Klipper board directory, copied into a clean checkout of a given Klipper
  commit at build time. Klipper's own files aren't patched. If one ever must be, the patch goes in
  `firmware/patches/` with a reason in its header.
- Builds go to `firmware/out/<version>-<chip>.so` and `.dict` (not in git).
- SIM voron-24 has two boards: an Octopus, `stm32f446xx`, 180 MHz, USB serial, and an EBB SB2209,
  `stm32g0b1xx`, 64 MHz, CAN at 1,000,000. SIM ten-color adds a Solo Lane Board for each lane.
- Pin names, ADC channels, PWM and SPI pins come from the chip's own Klipper source, so a bad pin
  is refused as on the real board.

## Klipper host (`host/`)

One stack for each printer: compose project `gg-<id>`. `host/sim.py up voron-24` starts one;
`stop` and `saved` take a name too. A printer that's printing or paused, or that another folder
started, is only replaced with `--replace` (`host/README.md`). Whatever sets a printer's host apart is in
`printers/<name>/host.toml`: versions, id, ports, subnet, board dictionaries, Mainsail's colors,
what the OrcaSlicer preset needs, how the page shows it, its 3D models, and whether the app has it on at first.
`host/printer.py` reads it, and nothing in `host/` or `tests/` names a printer's port or container. Run by itself, it
prints the list that the page gets as `/printers.json`; Vite asks it once, so start the page again after adding a
printer. `printers/leave-out.txt`, if there is one, names folders to skip. `host/workshop.py` starts and stops
a printer and the page together; what they started is in `local/run/workshop.json`. `README.md` says how to add a printer. One that comes with this
project also gets a row in the table of ports above.

| Container | What it is |
|---|---|
| `gg-<id>-net` | Holds the shared network and the published ports |
| `gg-<id>-host` | Klipper and Moonraker |
| `gg-<id>-mainsail` | Mainsail. Passes `/api`, `/websocket` and the rest on to Moonraker |
| `gg-<id>-simd` | `simd`, added by `compose.simd.yml` |

What `simd` provides, and what `gg-<id>-host` expects:

- `/run/dw/mcu`: a link to the pseudo-terminal for `[mcu]`; `/run/dw/mcu-<name>` for any other
  serial board. `prepare.py` links the config's own serial paths to these, so they aren't
  overridden. Both containers mount one `devpts` volume at `/dev/pts`, so a terminal opened in one
  exists in the other. Set its mode to 0660, group `tty`, or leave the default.
- `/run/dw/can0`: the CAN bus `can0`, as a socket. CAN boards answer on it by uuid. It carries what
  Linux's virtual CAN would, message for message (`core/sim-boards/src/can_bus.rs`). Klipper finds
  `firmware/hostclock/can.py` beside `klippy.py`, before python-can, and is unchanged. Any other
  program that opens `can0` fails: "No such device". Without a bus it can use, Klipper stops and says why.
- `/run/dw/clock`, with the pipes in `/run/dw/clock.wake/`: simulated time (`firmware/hostclock/`).
  It must exist within 10 s of the start. Klipper reads it once, at startup, so restart both
  together: use `sim.py up`. `simd` and the host's image must come from the same commit, so `sim.py up`
  builds both first (`host/README.md`).
- `/run/dw/pi_temp`: the "Raspberry Pi" temperature in thousandths of a degree. Optional; it's
  45000 until something writes to it, and nothing does yet. Write in place: Klipper keeps the file open.
- `simd` always listens on 28200. `gg-<id>-net` publishes that as the printer's own port, since
  `simd` shares its network.

A printer without a `config/` gets its config from `<name>/config/` in the folder that `DW_CONFIGS` names, in the
environment or in `.env` (`config_folder` in `host/printer.py`). The app's build sees that folder only while
`docker/bake.py` runs, and takes nothing but `.cfg` files from it.

Each run copies `printers/<name>/config/` into `local/run/<name>/`, adds `printers/<name>/overrides.cfg`,
if there is one, above the SAVE_CONFIG block, and prints every difference. The
container copies that to its own disk, so SAVE_CONFIG never reaches it; `sim.py saved` shows what
changed, and the next `up` throws it away. G-code, history and logs go too.

Tests: `tests/test_prepare.py` and `tests/test_build_files.py` (every printer, seconds, no Docker; the
second compares each build file with the printer's config, pin by pin), `tests/batch_check.py` (config and G-code
against the real boards' dictionaries, seconds), `tests/test_host.py` (no `simd` needed),
`tests/run_test.py` (everything, in real time), `tests/test_workshop.py` (`host/workshop.py`)
and `tests/test_in_use.py` (what `up` refuses to replace), both seconds and no Docker.
`batch_check.py`, `test_host.py` and `run_test.py` take a printer's name. `run_test.py` fails on what
Klipper logs and also on what the simulated machine reports, such as a grinding extruder or lost steps;
`--expect TEXT` names an event that's wanted. A new kind of harmless line in `simd`'s log has to be added
to `SIMD_FINE` there.

## Printer build file (`printers/<name>/build.toml`)

Boards (chip, commit, transport), where the printer's config is, and every
device with its pins and settings. `simd` reads only this. Pin numbers are written as in
`printer.cfg`, such as `octopus:PG6` or `ebb:PB6`. Section names: `[printer]`, `[boards.<id>]`,
`[[devices]]` (`type`, `name`, `pins`, `params`), `[machine]`.

## Parts catalog (`catalog/`, `printers/<name>/parts.toml`, `tools/catalog/`)

- `catalog/parts/<id>.toml`: one part. `catalog/schema/mounts.toml`: the only mount types there
  are. `catalog/schema/sources.toml`: the projects the facts come from, each at one commit.
- Every claim has `known`: `published` (with a link to the line), `measured` (by whom, when),
  `derived` (how) or `guess` (what to check). The loader refuses a claim without it.
- A part's own frame is the frame of the mount it plugs into: X right, Y back, Z up, millimeters.
  Builds are placed by adding offsets, in the coordinates of Voron's 2.4 r2 model.
- `printers/<name>/parts.toml` says what the printer is made of. It's separate from
  `build.toml`, which says what `simd` runs. A trial build, `printers/<name>/what-if/<trial>.toml`,
  names that one as its `base` and lists what it removes and adds.
- **`[[swap]]` is what the page's Parts panel lists.** In `parts.toml` it gives the printer's own part a name for each
  kind (toolhead, extruder, hotend mount, front idlers, carriage, cutter). A trial build has one for each kind it
  changes: the one it's the choice for, with the `model` that draws it (a folder in `catalog/`) and `but`, what that
  picture leaves out; and `also = true` for what comes with it. Each swap is a whole build that this has checked, so
  choosing one takes the last one out.
- `uv run python workshop.py --all --clearance` in `tools/catalog/` writes
  `local/catalog/<printer>/<real or trial>.json`, described by `catalog/schema/result.schema.json`,
  and a `.patch` for `printer.cfg` beside each trial. Finished examples for the web page, and
  every part in one `catalog.json`, are in `tools/catalog/samples/`. The printer's
  config itself is never changed.
- Clearance comes from the parts' own CAD, moved over everything the rails allow, good to 0.2 mm.
  The frame, gantry, bed and doors come from the converted printer of the same size
  (`local/models/voron24-<bed>.glb`, with its origin from `catalog/voron24-<bed>/structure.json`), or
  from Voron's 250 with its middle stretched when there's none. The result's `clearance.model` says which.
- A board's part file names its headers (`[cad] plugs`); the check moves a plug out of each one, away
  from the circuit board, and reports what's in the way. That catches a board put on back to front.
- `[[physics]]` in a part file (`heater_w`, `block_j_k`, `nozzle_mm`, `airflow_cfm`) is for the
  simulator's part swaps. A missing value means nobody has a source for it.

## State for the browser (`simd`'s port)

- WebSocket `/state`. First a JSON `hello` (printer, build, units, motor and heater names), then
  JSON `frame` messages at up to 60 a second: `t`, `motors` (angle in radians, unwrapped), `xyz`
  (nozzle, mm), `gantry` (four corner heights, mm), `tap` (mm lifted), `temps`, `targets`, `fans`
  (0-1), `leds`, `print` (state, file, progress).
- Beads go as binary messages: little-endian, 32 bytes each: `f32 x0 y0 z0 x1 y1 z1`, then
  `u16 width_um`, `u16 height_um`, `u16 temp_c10`, `u8 tool`, `u8 kind`. `kind`: 0 unknown,
  1 outer wall, 2 inner wall, 3 solid fill, 4 sparse fill, 5 support, 6 bridge, 7 skirt, 8 purge,
  9 string, 10 top surface, 11 overhang wall. `x y z` is the center of the bead's top edge.
- A client that connects late asks for beads from an index: `{"beads_from": n}`.
- Units: millimeters, degrees C, seconds. Printer axes: X right, Y back, Z up, origin at the bed's
  front-left. The web scene converts to three.js axes in one place only.

### Details

Every JSON message has `type`. `web/src/live/protocol.ts` has the exact types; `web/mock/` is a
working server to compare with. Hold a running simulator to this section with
`node web/mock/tools/check-protocol.mts ws://127.0.0.1:28200/state --structure <structure.json>`: it only
reads, and lists every mismatch.

**`hello`**, once, on connecting:

```json
{"type": "hello", "protocol": 1, "session": "k3f9...", "printer": "SIM voron-24",
 "build": "voron-24", "structure": "voron24-350", "units": {"length": "mm", "temp": "C", "time": "s"},
 "t": 812.4, "motors": ["stepper_x", "..."], "heaters": ["extruder", "heater_bed"],
 "sensors": ["extruder", "heater_bed", "chamber"], "fans": ["fan", "hotend_fan"],
 "fan_rps": {"fan": 110.0, "hotend_fan": 200.0},
 "leds": {"sb_leds": 3}, "displays": {"mini12864": [128, 64]},
 "corners": [[-60, -10], [-60, 400], [390, 400], [390, -10]],
 "beads": {"plate": 2, "count": 51234}, "history": 300, "controls": ["stop", "load_filament"]}
```

- `session` is random, new each time the simulator starts. If it changes, the page drops
  everything it knows. `history` is how many seconds of frames the simulator can send again (0 if
  none). `corners`: where the four `gantry` heights are measured, as nozzle positions. `controls` lists
  the commands it takes. `materials`, optional: what `load_filament` takes, and each one's usual nozzle
  temperature, `{"ABS": 255}`.

**`frame`:**

- `t` is simulated time in seconds, from `Ns`, to at least a microsecond. It only goes up. When
  simulated time pauses, frames stop or repeat the same `t`.
- `motors`, `temps`, `targets`, `fans` are objects by name. `leds`: by chain name, a list of
  `[r, g, b, w]`, 0-255. `displays`: by name, `{"width", "height", "on", "contrast", "pixels"}` as
  in the device's own status: `pixels` is hex, rows from the top, 8 pixels to a byte, leftmost in
  the highest bit.
- Motor angles are the **true rotor angle**, after any skipped steps, zero when the simulator
  started. Positive moves the axis the positive way: `stepper_x` is X+Y, `stepper_y` is X-Y, Z
  motors raise their corner, the extruder feeds plastic.
- `gantry` is in the order `stepper_z`, `z1`, `z2`, `z3`: front-left, rear-left, rear-right,
  front-right. Each is what the nozzle's Z would read if the whole gantry were level at that
  height, with Tap seated. `xyz` is the true nozzle tip: `z` = the gantry's height there + `tap`, where a
  tilted or twisted gantry's height is interpolated between its `corners`, along Y and then X.
- `beads`: how many beads were finished on this plate by time `t`; `plate`: which plate.
  Replay uses these to show the print as it was.
- `laying`, optional but wanted: the unfinished bead under the nozzle, or `null`:
  `[x0, y0, z0, width_um, height_um, temp_c10, tool, kind]`. It runs from there to `xyz`. Without it a
  long bead only appears once it's finished. `null` until it has a width and a height. It's drawn at
  the nozzle's height, and may turn out to sag once it's finished.
- `moved`, only after a print has come off the bed: `{"from": 812, "x": 3.1, "y": -0.4, "turn": 0.05}`.
  Beads from number `from` on, and the start of `laying`, are where they were laid **on the print**.
  To draw them where they are, turn them about the printer's origin by `turn` radians,
  counterclockwise from above, then add `x` and `y`. Beads before `from` (purge line, skirt) stay.
  It changes while the nozzle drags the print, and is in every frame until the plate is cleared.
  `xyz` and `track` are never turned.
- `tools`: what each tool number has held on this plate, by number:
  `{"0": {"material": "ABS", "color": "#1a1a1a", "loaded": true}}`. Beads carry only the tool
  number, so this is where the page gets their colors. An unloaded tool stays listed, because its
  beads are still on the plate; `clear_bed` drops the ones that aren't loaded.
- `mixes`, only with a filament changer: the colors of plastic that is part old, part new, by the
  number in a bead's `tool`, from 16 up to 255: `{"16": "#404040"}`. Tools are 0 to 15. Colors are
  added as they come up and never change on a plate.
- `changer`, only with one: `lanes` (`tip`, mm of path left to the nozzle; `left` on the spool, mm;
  `slipped`, mm the gears ground; `color`, `material`), `engaged` (the lane the extruder grips, or
  null), `buffer` (0 pulled, 1 pushed), `lever` (0 to 1, how far the cutter's is pressed), `cuts`, `failed_cuts`,
  `since_change_mm3`, `off_color` (delta E from the lane's own color; under 2 can't be seen),
  `off_color_mm3` (how much came out off color) and `trouble` (a sentence, or null).
- `parts`, if `controls` has `swap_part`: the slots whose part isn't the real printer's,
  `{"extruder": "orbiter-2", "sensor-before": null}`. `null`: nothing there now. `{}`: as it really is.
- `simulation`, when listed in `controls`, holds the requested `rate`, collision `mode`, `paused`
  and the latest `incident` on this plate, or `null`. An incident carries its `id`, `t` in simulated
  seconds, `action`, `text`, `plate` and machine `event`. A contact includes the bead number and
  `xyz_um` of the nozzle, in micrometres.
- `pace`, optional: simulated seconds per real second over the last 3 s, two decimals. When the PC can't
  keep up it falls under 1, and the page says "Running at 0.6×". Missing means 1.
- `faults`, if `controls` has `fault`: what can be broken on this printer,
  `[{"name": "loose_belt", "title": "Loose X/Y belts", "on": false}]`.
- `drivers`, optional: each motor's driver, `{"stepper_x": {"on": true, "run": 0.79, "hold": 0.79,
  "microsteps": 32, "trouble": null}}`. Amps RMS as its registers are set; `trouble` is a sentence.
- `tones`, only if the build has a beeper: what each plays, in hertz, or 0: `{"beeper": 1760.0}`. A beep
  shorter than the time between two frames can be missed.
- `temps`, `targets`, `fans`, `leds`, `displays`, `tones`, `tools`, `mixes`, `changer`, `parts`, `simulation`, `pace`,
  `faults`, `drivers`, `print` and `plate` may be left out when they haven't changed since the last frame on this
  connection. The first frame has everything.
- `track`, optional but wanted: positions between frames, for smooth slow motion. At 300 mm/s and
  5,000 mm/s², 16 ms between points cuts corners by up to 0.17 mm; 2 ms brings it to 0.003 mm.
  `{"dt": 0.002, "motors": {"stepper_x": [...]}, "xyz": [[x, y, z], ...], "gantry": [[...], ...],
  "tap": [...]}`. All lists have the same length *n*; sample *i* is at `t - (n - 1 - i) * dt`, so the
  last one is the frame itself. Samples cover the time since the last frame.

**Beads.** Each binary message starts with 16 bytes: `u32` magic `0x44414542` ("BEAD"), `u32 plate`,
`u32 first` (index of its first bead), `u32 count`. A message is at most 1 MB (32,000 beads).

- The plate number goes up when the bed is cleared, and bead numbers start again from 0.
- A connection gets **no beads until it asks** with `beads_from`. That sets where it is on the
  current plate; from then on the simulator sends every bead once, in order. Asking again moves it.
- `{"beads_from": n, "plate": p}`: if `p` isn't the current plate, the simulator starts from 0.
- The page checks `first` against what it has: it drops overlaps and asks again after a gap.
- A bead is sent once it's finished, before or with the first frame that counts it.

**Messages from the page** (JSON):

| Message | Does |
|---|---|
| `{"beads_from": n, "plate": p}` | Sends beads from `n`, then new ones |
| `{"frames_from": t}` | Sends one `history` message, `{"type": "history", "frames": [...]}`: whole frames after `t`, as far back as `history` seconds; `track` may be left out, and so may whatever hasn't changed since the frame before it in the list. Always answered, even if the list is empty. Used on connecting and after a dropped connection |
| `{"rate": {"hz": 60, "track": true}}` | Frames a second for this connection. A hidden page asks for 5 without `track` |
| `{"do": "<command>", "id": 7, ...}` | A command. Answered by `{"type": "reply", "id": 7, "ok": true}` or `"ok": false, "error": "..."` |

With a changer, `tool` in `load_filament` and `unload_filament` is the lane, and its spool is
hung there, not pushed into the extruder. It adds the faults `stuck_filament`, `empty_spool` and
`failed_cut`; `tangled_spool` is the lane in use.

Two faults are for a print gone wrong: `print_loose`, and `crashed_toolhead`, which happens once, at
the next fast move, and then switches itself off. A printer whose toolhead board is on CAN also has
`can_dropout`: `core/simd/src/cable.rs` then drops every message to and from that board, and Klipper
has to notice.

Commands: `stop` (the emergency stop button), `load_filament` (`tool`, `material`, `color` "#rrggbb",
`diameter`), `unload_filament` (`tool`), `swap_part` (`slot`, `part`), `change_plate` (`plate_type`),
`clear_bed`, `device` (`name`, `command`: passed to that device's `control`, such as the display's knob),
`fault` (`name`, `on`) and `simulation` (below). A command that would be unsafe or impossible is refused with a reason a
person can read.

`swap_part`: `slot` is an `id` in the printer's `parts.toml`, `part` an id in `catalog/parts/`. The slot
`build` swaps everything at once: `part` is then the name of a file in the printer's `what-if/`, or
`real`. The reply also has `changed` and `notes`, lists of sentences to show, and `config`, the settings
Klipper has that don't match the new parts: `{"section": "extruder", "option": "rotation_distance",
"action": "set", "now": "46.9", "needs": "4.69", "why": "...", "known": "published"}`. `option` is
`null` for a whole section, `action` and `known` are as in the catalog, and `now`, `needs` and `known`
may be `null`. `notes` names the values that are guesses or missing. The simulator doesn't change Klipper's
config. When Moonraker is configured, swaps require a recent idle status and a loaded
configuration. A failed or stalled poll cannot authorize a swap.

**Live controls** apply to the whole running simulator. Send one change at a time, for example
`{"do":"simulation","id":1,"rate":8}` (1 to 16) or `{"do":"simulation","id":2,"mode":"pause"}`.
The default `warn` records the collision and continues. With `pause` the scheduler stops after
the current 16 ms frame, including the shared host clock. The server still handles page connections.
The only commands available then are emergency stop and `{"do":"simulation","id":3,"resume":7}`,
where 7 is the example incident ID. A stale ID cannot release a later pause. With `fail` the simulator
asks Moonraker to stop Klipper, advancing the clock while it handles shutdown. If no host is configured
or the request fails, the simulator exits with an error. Quick looks collect events without applying
a live policy. See [contact geometry](../core/sim-machine/README.md#contacts).

**Replay is the page's job.** The page keeps the last few minutes itself, and pauses, slows and
rewinds its own copy; the simulator never stops for it.

### Where `kind` comes from

The machine only knows what it can feel: strings, blobs of purged plastic, and lines hanging in the
air. A string can also be a thread that seeped out on a move without plastic. A sagging bridge is several
beads, end to end, lower in the middle. The rest is in the slicer's `;TYPE:` comments, which Klipper skips. Klipper isn't changed, and
neither is the print's config. `core/simd/src/line_types.rs` works it out:

- `simd` asks its own Moonraker for `virtual_sdcard`'s `file_position`, and reads the print's file up
  to a little past it, so a 600 MB file costs nothing. Each extruding move becomes a line with its two
  ends, its plastic and its type.
- `file_position` only says what Klipper has read, about 2 s ahead of the nozzle. So a finished bead
  is matched to the line it lies on: close to it, parallel, at the right height, and near where the
  plastic laid since the last match says the nozzle should be in the file. That last part tells apart
  lines that repeat in the same place on the next layer. A bead that covers several lines gets the
  type that most of its length has.
- A bead that matches nothing takes the type of the line just before it: it's the last of that line's
  plastic, laid while the nozzle moves away. If beads keep missing, such as after a layer shift, they
  take the type at their place in the file. One laid by a macro before the file's first line is a purge.
  Anything laid while no file prints stays as the machine said.
- The slicer's type wins over the machine's "bridge", because sparse fill hangs in the air too.
  Strings and blobs stay what they are.
- A bead gets its type before any page can read it, so it never changes later.
- A bead has one type. If a wall turns into an overhang halfway along a straight side, at the same flow,
  both halves are one bead, and one of them has the wrong type.
- `core/simd/src/line_types_test.rs` prints on the simulated machine and compares each bead with the move
  that laid it. `node tests/line_types.mts ws://127.0.0.1:28200/state print.gcode` checks a live print
  against its G-code, by place alone.

## Quick look (`local/quicklook/<printer>/<name>.dwql`)

Repeated file names get numbered suffixes so earlier results survive. Rebuilding the index skips
damaged headers and logs their file names.

A whole print in minutes, to scrub through before printing it. `firmware/quicklook/quicklook.py` makes
it: Klipper's batch mode works out every step, and `simd quicklook` drives the same machine model
with them, with no boards, no clock and no waiting. Batch mode pretends that every endstop and probe
triggered, and skips heating, so the bed is flat, the gantry level and every temperature the one
asked for. The header says so, in sentences for the page to show.

**Quick look's Klipper has one line changed;** the simulated printers' has none. Klipper keeps every
message it sends until a board confirms it, and batch mode has no board, so a print of 17 million moves
would need about 4.3 GB. `firmware/quicklook/free-sent-messages.patch` frees them once they're written. It goes only
into images named `gg-fw-quicklook-patched-*`, whose build fails if it doesn't fit. It changes no result:
`compare.py --identical` finds the same bytes in every array with it and without it (`quicklook.py --stock`).

One file, little-endian: the 8 bytes `DWQUICK1`, a `u32` length, that many bytes of JSON, then plain
arrays. Each array starts at a multiple of 8 bytes, so a typed array can be laid over the file.
**All of them are in the order of the print**, so any range of one is a stretch of the print and can be
fetched by itself.

| Array | Type | What |
|---|---|---|
| `beads` | 32 bytes each | Finished beads, exactly as in the live messages |
| `t` | `f64` | The timeline: seconds, always rising |
| `extruder` | `f64` | mm of filament fed by the extruder's motor |
| `file` | `u32` | Byte of the G-code that the toolhead has reached |
| `beads_done` | `u32` | Beads finished by then, as `beads` in a live frame |
| `x`, `y`, `z` | `f32` | The nozzle, mm, without the belts' ringing |

The timeline has a row only where the straight line between two others would be off by more than
`within_mm`, and at least one a second. Blend the two around a moment to get it.

The header is a live `hello` without `session`, `leds`, `displays`, `history` and `controls`, and with:

- `quick`: `true`. `done`: `true`. `t`: when the print ends. `beads`: how many there are.
- `arrays`: `[{"name", "type", "offset", "length"}]`: `offset` in bytes from the start of the file,
  `length` in items. The type of `beads` is `bead`.
- `radians_per_mm`: for each of `motors`, how far it turns for 1 mm of X, Y, Z and filament. The sum
  gives `motors` of a live frame, apart from a constant. `gantry` is `z` four times and `tap` is 0.
- `tools` and `mixes` as in a live frame. The filament is what the file was sliced for, if it says.
- `layers`: `[{"bead", "t", "file", "z"}]`: each layer's first bead, when it starts and where in the file.
  From the slicer's comments, or from the beads' height if there are none.
- `skipped`: `[{"from", "to", "what", "text"}]`: stretches that aren't tested, in seconds. `what` is
  `homing`, `leveling`, `probing`, `heating` or `changing filament`; `text` is a sentence to show. Heating has
  no length: `from` and `to` are the same.
- `problems`: `[{"t", "file", "text"}]`: what went wrong in the machine, such as `The toolhead hit the end
  of x.`, and a command that Klipper refused.
- `stopped`: `null`, or the one of `problems` that ends the print: a refused command, such as a move that's
  out of range. A real print stops there, so everything up to it is there and nothing after it.
- `notes`: sentences on what this can't show, for every print.
- `made`: what it came from: `gcode` (`name`, `bytes`, `sha256`), `config_sha256`, `build` and
  `build_sha256`, `commit` of this repo, and `uncommitted` if there were changes on top of it.

**While it's being made**, `<name>.part/` holds each array so far in a file of its own, named like the
array, and `progress.json`: the header with `done` `false`, `progress` (`share`, 0 to 1; `seconds` so
far), and in `arrays` a `file` instead of an `offset`. The arrays only grow, and each has at least the
`length` that `progress.json` gives. The folder goes when the file is there. The file is written under
another name first, so it's always whole.

`index.json` in the printer's folder lists what's there: `results` (`name`, `file`, `bytes`, and `t`, `beads`
and `made` from the header), `making`, the `<name>` of the one being made, or `null`, and `failed`, `null` or
the `name` and `text` of the last one if it came to nothing.

`<name>` is the G-code file's name with only letters, digits, `-` and `_`. If anything had to be
changed for that, the start of the SHA-256 is added.

**In the page**, `web/src/quicklook/` reads one in parts and shows it like a live printer: `QuickLook` and
`LiveClient` are both a `PrintSource` (`web/src/live/source.ts`), so the drawing loop, the slider and the
speeds are the same for either. It has no fans, lights, displays or bed temperature, as the file has none.
`node web/mock/demo.mts`, then `?quick=<printer>/<name>`, shows one on its own.

**The page's server** (`web/server/`, used by `web/vite.config.ts`) answers only this PC and only its own page:

| Request | What |
|---|---|
| `GET /local/...`, `GET /catalog/...` | Files, whole or one range of bytes (206; 416 if it can't be had). Nothing outside the allowed folders, links included |
| `POST /quicklook/start?printer=<name>` | Makes one from the G-code in the body, up to 1 GB; `X-File-Name` is its name. 409 if the page is already making one |
| `GET /quicklook/job?id=<id>` | The job accepted by `start`, with its `id`, `printer`, `file`, `stage`, `name` when available and `text` on failure. Omit `id` for the most recent job |
| `POST /quicklook/cancel?id=<id>` | Stops the active job only if the ID matches. A stale or missing ID returns 409 |
| `GET /quicklook/older?printer=&name=` | A sentence if that printer's config, or its description, has changed since it was made |

It runs `quicklook.py` through `web/server/quicklook_run.py`, which prints `making <name>` when the work starts and
stops when its input closes, so nothing goes on if the server ends. `DW_SIMD_TARGET` picks the build of `simd`.

## Models

- glTF binary (`.glb`), in meters with Y up, as glTF requires. Every node keeps its CAD name in
  `name`; `extras` holds `cad_path`, `bbox_mm`, `source`, `license` and, once known, `part_id`.
- Detail levels are separate nodes named `<part>__lod0`, `__lod1`, `__lod2` and, only where it saves
  enough, `__lod3` for small views and shadows; without one, use level 2. A part's levels have the same
  primitives and materials in the same order.
- `extras.hidden` marks a part nobody can see from outside while everything is in place: `"always"`, or
  `"closed"` if panels or skirts cover it. Skip those parts to save time, but bring them back for
  see-through parts, the taken-apart view and part swaps. `tools/cad/preview/hidden.mts` writes the
  marks; run it again after converting a model.
- A frame's file is named by its size, `voron24-330.glb`. Swap files (`toolhead-a4t.glb`,
  `front-idlers-bfi-330.glb`) share the frame's origin.
- A toolhead can be built on another: `[[include]]` takes groups from its `assembly.toml`, with a `move` if they sit
  elsewhere, and `like` in its `machine.toml` takes everything that isn't said again.
- Original CAD: `local/cad/<source>/`. Converted models: `local/models/`. Neither is ever in git: most of
  the CAD's licenses, or the lack of one, don't allow it here.

## Structure: how a model moves

`catalog/<model>/structure.json`, checked by `catalog/voron24/structure.schema.json`, says which glTF
nodes belong to which moving body, and where every motor, wheel, belt, rail, fan, chain, light and
display is. It's in millimeters and printer axes, as the parts stand in the CAD model. The rig
(`web/src/rig/`) is built from it; nothing about a Voron is hard-coded there. Check one with
`node web/src/rig/tools/check-structure.mts <structure.json> [model.glb ...]`: it checks the file, that every
node exists, that belts keep their length and chains and cables reach over the whole build area, and prints what
each motor turns.

- `hello.structure` is the folder's name in `catalog/`, which is also the file's `printer`.
- Z belts end on the `gantry`. If it's twisted, a belt's teeth stay in its motor pulley's grooves, and
  the difference goes to the clamps.
- A wheel is turned by a belt, a shaft, a gear, or the filament it presses on (`filament`).
- A chain's `nodes` are its CAD links in order from the first end. The rig replaces them with copies of
  `link_node`, or of a plain link if there is none.
- `model.files` can hold several models, such as the frame and a toolhead. `model.without` lists what to
  leave out of them because another file replaces it. A group whose name repeats is given with the one
  it's in: `gantry/y_chain_end`.

`tools/cad/structure.py` writes the file from the CAD, and `node tools/cad/preview/preview.mts` shows the
converted CAD on the real rig.

**A filament changer** stands beside the printer and has its own, simpler file, `catalog/emu/changer.json`:
for each lane its gear, spool and rollers with their axes, and where the filament goes in and out.
`web/src/changer/` turns them from a frame's `changer.lanes` and `motors`, and paints each lane's tube
with its filament as far as the tip has come (`tubes`, written by `emu/make_lanes.py`). A structure's
`model.place` puts a part from another model where the CAD has none.

## The page (`web/src/`, except `beads/`, `live/` and `rig/`)

`npx vite` in `web/` serves it at `http://127.0.0.1:28101/`. Scene units are meters, Y up, front +Z.
`src/app/app.ts` puts it together, `src/app/printers.ts` lists the simulated printers it knows, and
`src/ui/` is everything on top of the picture. `window.sim` holds it all for tests.

- **Address options:** `printer=voron-24`, `view=nozzle`, `q=low|medium|high|ultra`, and
  `state=ws://127.0.0.1:<port>/state` (URL-encoded) for a simulator on another port.
- **The logo** is a picture in `index.html`, before `#ui`: it stays when the panels are hidden, and an open panel covers it.
  `PhotoMode.save` draws it on saved photos. `node brand/make.mjs` makes every size of it, the icon, the banner and the social
  card.
- **One printer at a time.** `mount` in `app.ts` swaps in another without restarting: the old picture
  is held while the new one's shaders compile. `Printer.dispose` must free all it drew.
- **Swaps** come from the parts catalog's results in `local/catalog/<printer>/`, `[[swap]]` among them: no build or
  model is named in the page's code. One click in the Parts panel gives the simulator the parts, and the picture
  follows; with no simulator running, only the picture changes.
- **What's done by hand** is in `src/app/hands.ts`: changing filament or parts, taking the print off,
  breaking things. It obeys the simulator's refusals: it heats, unloads and waits for things to cool,
  as a person would. `src/app/readings.ts` finds which part is which motor, fan, heater or board.
- **What Klipper is doing** (homing, leveling, heating) and the case light's pin come from Moonraker,
  through the page's own address. `vite.config.ts` lets only this page use that way in.
- **Part data rides on the vertices**, so parts that share a material are drawn together
  (`src/app/batches.ts`): `uv` and `uv1.x` hold the print position, `color.xyz` the smooth normal,
  `uv1.y` and `color.w` a packed color and finish. Read or write them only through `src/materials/`. The
  table in `src/model/voron.ts` turns material and part names into finishes.
- **The room is baked** with Blender into `public/room/` (regular Git files), one light map per lamp, so lamp color
  and brightness can change live. To rebuild: `node tools/room/fetch.mjs`, then the command at the
  top of `tools/room/build.py` (about 9 minutes; it holds the graphics card, so take `local/gpu.lock`).
  Its photographed textures and tools are Poly Haven's, CC0.
- **The printer's shade on the room** isn't in the baked light, so `src/scene/printer-shade.ts` works it out:
  it looks at the printer from 64 points on each lamp, one a frame, whenever doors, panels, the exploded
  view or the gantry's height have changed. The bench gets ordinary live shadows instead.
  `src/scene/inside.ts` keeps part of the room's soft light out of the closed printer.
- **Moving and still pictures** are drawn differently (`src/render/live.ts`). While something moves, each
  frame stands alone, with soft shadows from the lamps' middles. After 0.3 s without a change, frames that
  each look from another spot on the lens and the lamps are averaged behind the last moving picture, and
  shown once there are enough of them. Never show those frames singly: the picture flickers.
- **The camera stays in the room** (`src/app/stay-inside.ts`): walls, ceiling and floor bring it closer, and
  it doesn't look up through the bench. The back wall is too close to the printer for that, so it dissolves
  when the camera gets there (`Room.makeWay`), and small things melt away right in front of the camera.
- **Photo mode** traces the same scene. Mark an object `userData.liveOnly` to leave it out, and add
  what replaces it through `photo.extras`. `node tools/photo-check.mjs` takes one small photo; run it
  after any change to the scene or its materials, because photo mode builds its own shaders from them.
- **Frame times** on High, the default, December 2026: RTX 4070, headless Chrome with
  its frame rate cap off, 1,466,808 beads that keep growing, the camera moving. A 330 mm Voron 2.4 was moved by
  `web/mock`; SIM ten-color was the running one, standing still. Median and, in brackets, 95th percentile, ms:

  | View | Voron 2.4, 3440x1440 | ten-color, 3440x1440 | Voron 2.4, 2560x1440 |
  |---|---|---|---|
  | Whole printer | 9.4 (11.5) | 13.0 (23.8) | 12.1 (21.5) |
  | Toolhead | 12.2 (15.8) | 13.6 (16.9) | 14.7 (20.0) |
  | Nozzle | 13.0 (17.2) | 17.0 (21.5) | 16.1 (21.5) |
  | Belts | 12.9 (16.1) | 15.9 (22.1) | 15.2 (22.5) |
  | Lanes | | 12.4 (16.9) | |
  | PC's processor in use | 35 to 39% | 41 to 52% | 52 to 60% |

  So High makes 60 a second in these four views of the Voron 2.4. ten-color costs 1.4 to 4 ms more, and its nozzle
  view just misses. More than one frame in twenty can still take longer than 16.7 ms.
- **The processor is the limit, not the graphics card:** our own code on the main thread takes nearly the
  whole frame. That's why the smaller picture above was slower: the PC was busier. With other programs using
  70 to 95% of it, ten-color took 15 to 21 ms. Only compare times taken at about the same load.
- The Voron 2.4 at 3440x1440, whole printer and nozzle: Low 13.5 and 9.1 ms, Medium 10.6 and 12.2 (both with the PC 54 to
  66% busy, so they look worse than they are), Ultra 14.8 and 26.0. All but Ultra draw at most 3.7 million
  pixels and enlarge that (`pixels` in `src/render/live.ts`); a 3440x1440 screen has 5.0 million. Soft
  shadows cost the graphics card the most: `setShadowQuality` in `src/scene/lights.ts` says how many
  lookups each light gets.
- A finished photo took 40 s at 1280x720 and 97 s at 3440x1440.
- `node tools/off-check.mjs` opens every printer switched off and checks that it looks like it (90 s); run
  it after a change to what's drawn from frames. `node tools/shots.mjs <folder>` takes the standard views;
  `node tools/timing.mjs` measures frame time by quality, with a big print if asked. All take
  `local/gpu.lock`. `web/mock` has a simulator without firmware for trying the page:
  `node server.mts --port 28290`.

## Sound (`web/src/sound/`)

The page makes the sound itself, from the same frames as the picture. There are no recordings.

- **Pitch is worked out.** A 1.8 degree stepper hums at 50 times its turns per second, so 1.25 Hz for each mm/s of belt on
  a Voron 2.4. `History.turned` gives the rotor angles between frames. A fan's blades pass at 7 times its turns; the 7 is a `GUESS`.
  `fan_rps` in `hello` gives its top speed, and `tones` in a frame the beepers.
- **Loudness and tone are guesses**, made without a recording to compare with. The numbers are at the top of `synth.ts`.
- `listen.ts` turns each picture's stretch of time into a `Block`. `synth.ts` plays blocks, in the browser's audio thread
  through `worklet.ts`, and in Node for the tests. It keeps two pictures' worth waiting, so sound is about 0.05 s late.
- It follows the time slider: slower is lower, and paused is silent. Quick looks and hidden pages are silent.
- After an emergency stop the motors go silent, but the hotend fan runs at full speed, as Klipper sets it to.
- Voron's own config leaves the display's buzzer out. An `[output_pin beeper]` on `EXP1_1` turns it on.
- Measured in the page with SIM voron-24, 2026-12-26: X, Z and one motor alone at 88 to 265 Hz, and the beeper at 1760 Hz, all within
  0.1%; a motor last heard about 0.1 s after the emergency stop. Making the sound takes 1.5% of a processor core, and
  the page 0.03 ms a picture.

## Comparing a print with its model (`web/src/compare/`)

- `new Compare(beads)` and `new ComparePanel(compare)` are all a page needs; `index.ts` lists the calls.
  The STL or 3MF is read in a worker on this PC and goes nowhere else.
- **What is compared:** outer walls, overhang walls and top surfaces. A slicer cuts the model at the
  middle of a layer and lays the outer wall just inside the cut, so at that height the bead's outer edge
  belongs exactly on the model. The distance from there to the model is the miss.
- **Where the model goes:** the slicer's object outlines (`EXCLUDE_OBJECT_DEFINE`) say where, or else the
  beads' own outline does. The walls then settle the exact turn, which side was down, and which copy.
- `npx vite --port 28104 --strictPort` in `web/`, then `/src/compare/demo/index.html`: made-up prints.
  `node --test src/compare/*.test.ts` needs no browser; `bench/tools/compare.test.mts` does.
