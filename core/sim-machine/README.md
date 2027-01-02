# sim-machine

The physical printer: motors, belts, a gantry that can tilt, Tap, heat, filament and the beads it
lays. It implements `World` from `sim-types`, so the simulated boards drive it and measure it. It
knows nothing about Klipper.

```rust
let mut m = Machine::from_build_file(&text)?;   // the [machine] section
let beads = m.beads();                          // for another thread: beads.snapshot() any time
m.step(t, motor, dir_level, microsteps);        // World: the boards call this
let frame = m.snapshot(t).frame(&m.names(), true); // the browser's `frame` fields
```

`bash tools/rust.sh cargo test --release -p sim-machine` runs the tests, `cargo bench -p sim-machine`
the benchmark. The example `gcode` prints a G-code file.

## What the caller must know

- **Ids are positions in the lists** of `[machine]`, from 0. `motor_id("stepper_x")` and the like
  look one up. An unknown id is ignored, or reads as room temperature or "not triggered".
- **Steps count only while a motor is powered** (`motor_power`). At the start none are, and the
  gantry stays where `start_heights` puts it.
- `step`'s `forward` is the DIR pin's level. `positive_dir_high` says which level moves the axis
  the positive way: `false` where the config has `dir_pin: !`.
- `snapshot(t)` is for the last multiple of 2 ms; `Snapshot::t` says which. It hands over the
  `track` since the last call, so have one caller and share the result.
- `Snapshot::frame` gives `t`, `motors`, `xyz`, `gantry`, `tap`, `temps`, `fans`, `beads`, `plate`,
  `moved` once a print has come loose, and `track`. The caller adds `type`, `targets`, `leds`, `displays` and `print`.
- `accel` reads +9.8 on Z at rest, as an accelerometer does.
- `take_events` tells what went wrong (steps while off: only after 50 ms, because Klipper's input
  shaper steps a few ms before it switches a driver on): hit the frame or bed, extruder slipping, ran out, heat creep,
  steps while off, lost steps, crashed.
- A sagging bead is stored where it hangs. `bead_as_asked` gives a recent one at the nozzle's height,
  to compare with the G-code.
- Which color a bead has: a bead holds its tool number. The protocol doesn't say what color a tool
  is; `Snapshot::filament` does, for the loaded spool.

## Commands from the page

`load_filament`, `unload_filament`, `clear_bed`, `change_plate` and `set_fault` return
`Err(reason)`, written for a person, when the command makes no sense or would be unsafe: the
printer moved in the last half second, the sheet is at 60 °C or more, the nozzle is less than 10 mm
up, the extruder still grips the filament. Also `cut_filament`, `move_by_hand` and `set_switch`.

Faults: `loose_belt`, `clogged_nozzle`, `tangled_spool`, `part_fan_stopped`, `hotend_fan_stopped`,
`hotend_heater_dead`, `bed_heater_dead`, `hotend_sensor_loose`, `tap_stuck`; with a changer also
`stuck_filament`, `empty_spool` and `failed_cut`, and `tangled_spool` is the lane in use. Broken wires are the
devices' business (`control` in `sim-devices`). Three more:

- **`print_loose`:** the print comes off the bed. The nozzle then drags it along now and then, and
  turns it. Beads stay where they were laid *on the print*, and `moved` says where the print is, so a
  million beads needn't be sent again. New plastic lands on whatever is there now. Switching it off
  sticks the print down where it is. `clear_bed` ends it.
- **`crashed_toolhead`:** the toolhead catches on something at the next move faster than 60 mm/s. The
  A and B motors jump back 2 to 6 times, 0.8 mm of belt each. Then it's free and the fault switches
  itself off, so everything after it is shifted. If the move turns back first, the fault waits for the
  next fast one. Klipper doesn't notice, and a real one wouldn't either.
- **`can_dropout`:** only if the caller gave the machine a cable (`set_can_cable`). `simd` does if the
  board that drives the extruder is on CAN. The machine only holds the switch; `simd` drops the
  messages. Nothing tells Klipper: it and the board's firmware have to notice. In the simulator
  they did after about 5 s: Klipper stopped with "Heater extruder not heating at expected rate" (it
  takes an old temperature for 0), logged a timeout with the board 7 ms later, and the EBB's firmware
  switched its own heater off. After the cable was back, `FIRMWARE_RESTART` was enough.

`skip_steps` stays **off** for everything else. It would compare each move with the motors' torque,
which is partly a guess, so a normal print could lose steps for no real reason. In a crash that
doesn't matter: a frame part pushes back harder than any motor can.

### Swapping parts

`Parts::load` reads `catalog/parts/`, the printer's `parts.toml` and its trial builds in `what-if/`.
`Parts::swap(slot, part)` checks that the part fits, then changes the machine. `slot` is an `id` in
`parts.toml`; `build` swaps a whole build, with `part` the name of a trial build's file, or `real`.
Refused, with a reason: a part that has no place, or that the catalog says is blocked; a fan with
the wrong voltage; an extruder whose `rotation_distance` the catalog doesn't know; and anything while
a heater is on, the nozzle or sheet is at 60 °C or more, the printer moves, or filament is in the way.

| Changes | From |
|---|---|
| Moving weight, so ringing, gantry load | The parts' weights, added to or taken from the printer's own |
| Filament for a turn of the motor | `rotation_distance` and `gear_ratio` in the extruder's `config` |
| Whether the nozzle can probe | The tag `nozzle-probe` |
| Heater power, heat capacity, nozzle size, airflow | `[[physics]]` rows, `what` = `heater_w` (hot, at 245 °C), `block_j_k` (block and nozzle), `nozzle_mm` or `airflow_cfm`. Without a row the number stays as it was |

The answer has `changed`, `notes` and `config`: the settings Klipper needs for the new parts and has
wrong. Nothing changes Klipper's config; a real swap needs that done too, and so does this one. `notes`
names every value the catalog only guesses at and every one it doesn't have; none is filled in.
**Not changed by a swap:** where the nozzle sits, the toolhead's board and its pins, sensors and lights,
and pressure advance. The model of a smaller or larger nozzle only changes the pressure lag.

## The `[machine]` section

`machines/example.toml` is a complete one, for a made-up printer. `src/config.rs` describes every setting.
Only the lists have to be given; the rest has defaults, **which describe a usual 330 mm Voron 2.4 and not
yours**, so a real printer's file should name every value measured for it. A misspelled name is refused, except in `switches`.

| Table | Holds |
|---|---|
| `frame`, `gantry`, `bed`, `tap` | Hard stops, starting heights and tilt, plate and its shape, trigger travel |
| `perfect` | `true`: plastic neither seeps nor sags. For tests that need exact beads |
| `resonance`, `torque` | Ringing; skipped steps, off unless `skip_steps = true`, except in a crash |
| `heat`, `filament`, `beads` | Heat stores and losses; what's loaded and how it flows; when a new bead starts |
| `soft` | Seeping and sagging |
| `[[motors]]` | `name`, `drives` (a, b, z0 to z3, extruder), `positive_dir_high`, `rotation_distance`, `gear_ratio` 1, `full_steps` 200 |
| `[[heaters]]` | `name`, `heats` (nozzle, bed), `power_w` at 25 °C |
| `[[sensors]]` | `name`, `at` (nozzle, bed, bed_surface, chamber, toolhead, electronics, room), `noise_c` 0, `offset_c` 0 |
| `[[fans]]` | `name`, `cools` (part, hotend, electronics, bed, nothing), `max_rps`, `spin_up_s` 0.4, `start_duty` 0.1 |
| `[[switches]]` | `name`, `kind` (axis_max, axis_min, tap, filament, manual), and `axis` and `at`, or `above_nozzle_mm`; for a changer, `lane_entry` and `lane_exit` with `lane` |
| `changer` | A filament changer: below. A motor that `drives = "lane"` belongs to one of its lanes |
| `[[readings]]` | `name`, `kind` (buffer: 0 pulled, 1 pushed). What isn't a temperature or a switch; `World::reading` gives it |

## Filament changers

`[machine.changer]` puts a filament changer before the extruder, with one motor to a lane, as an
EMU has. `src/changer.rs` moves the filament, `src/color.rs` mixes the colors, and
`tests/changer.rs` drives both by motor steps alone.

- **Path:** each lane's own tube (`lanes[].tube_mm`), the combiner, the shared tube
  (`shared_tube_mm`), the extruder's gears, the blade, the nozzle. Two filaments can't pass the
  combiner together: the second one jams there, and the lane's gears grind it.
- **Buffer:** the lane's motor and the extruder each move their own end of the filament. The
  difference is slack, from 0 to `buffer_mm`. At either end one of the two slips.
- **Cutter:** its lever touches the frame at `touch_x` and is home at `pressed_x`, and it pushes
  back with `force_n`. If the gantry stops short, or the blade is worn (`cuts` past `good_for`
  make a failed cut more and more likely, and the push harder), the filament isn't cut.
- **Tips:** an uncut tip has a blob, and jams in the tube `blob_jams` of the time.
- **Color:** the melt is `washout.melt_mm3` in rings: the middle runs fastest, the wall hardly
  moves. Old plastic leaves with the new, and each bead gets the mixed color. The values are
  fitted to OrcaSlicer's flush volumes (within a factor of 2, 1.6 on average), which are a
  formula, not measurements. `off_color` says how far off the color still is.

## Noise

Everything is exact unless asked otherwise. The build files in `printers/` ask for:

- **Thermistors:** set `noise` on the thermistor in `[[devices]]`, not `noise_c` here, or it counts
  twice. It's in converter counts for each sample; Klipper averages eight.
- **Probing**, in `[machine.tap]`: most touches vary by `touch_spread_mm`, and a `stray_share` of them by
  `stray_spread_mm` instead. The first at a new point reads `first_touch_mm` lower, give or take
  `first_touch_spread_mm`. Real Taps behave so: one even spread with the same average needs more touches
  and more time, because Klipper starts a point again when three touches differ by more than its limit.

## Where the numbers come from

**They're examples.** The formulas are physics. The amounts are rounded ones that make a usual 330 mm Voron
2.4 with a Tap and a 24 V high-flow hotend: they started from fits to a real printer's temperature logs and
from data sheets, and were then rounded. So the simulated printer heats, cools, wobbles and probes like a
Voron, but **nothing here says how yours behaves**. Measure your own printer and put its values in its build
file.

### Motion

| Setting | Value | Source |
|---|---|---|
| Rotation distances, gear ratios, directions, endstops, gantry corners | | The printer's config |
| Tap trigger, bed shape, resonance | | **Examples** in each build file |
| Damping | 0.06 | **Guess**: usual for a Voron |
| Moving mass X, Y | 0.65, 1.25 kg | **Guess**: only their ratio matters for the two frequencies |
| Friction X, Y | 2, 3 N | **Guess** |
| Twist the gantry follows | 0.91 | Fitted: a leveling leaves about 9% of the tilt after each pass |
| Travel past each axis end | 3 mm | **Guess** |
| Tap's highest lift | 4 mm | **Guess** |
| Motor torque | 0.59 N m at 2.0 A | LDO-42STH48-2004AC data sheet |
| Speed where torque falls, Z stiffness, gantry mass | 8 turns/s, 200 N/mm, 4.5 kg | **Guess** |

### Heat

A log shows temperatures, not watts. Multiply every watt, J/K and W/K by the same factor and nothing you
can see changes, so the watts rest on two **assumed** heat capacities: 3000 J/K for the plate, with its
magnet and sheet, and 6 J/K for the hotend block. `HeatConfig` in `src/config.rs` has every value. The least
certain ones:

| Setting | Value | Source |
|---|---|---|
| Plate to sheet | 60 W/K | **Guess**: nothing measures the sheet. At a bed of 115 °C it makes the sheet about 86 |
| Nozzle's loss that goes to the toolhead | 0.15 | **Guess** |
| Electronics | 25 W, 600 J/K, 1.2 W/K, fans add 3 | **Guess** |
| Heater pad, chamber air, panels and frame | | Fitted, and good to about 20% |

### Filament and beads

| Setting | Value | Source |
|---|---|---|
| Pressure lag | 0.035 s | An example `pressure_advance`, which should cancel it |
| Nozzle to gears; to the two filament sensors | 45; 30 and 75 mm | **Guess** |
| Thicker when colder | e times per 40 °C | **Guess** |
| Most it can melt | 24 mm³/s | **Guess**: a high-flow hotend |
| Heat to melt it | 0.0021 J/mm³/K | Handbook density and specific heat of ABS |
| Softening and usual temperatures | `MATERIALS` | **Guess**: usual ranges |
| Squeeze before the gears slip | 1.5 mm | **Guess** |
| Heat creep jams it | Toolhead over 100 °C | **Guess** |
| Fan speeds | 60 to 200 turns/s | **Guess** |

### Threads and sagging

**All of this is an estimate.** The formulas are physics; the amounts were chosen to look like
usual ABS, and no print was measured. `perfect = true` turns both off.

| Setting | Value | Source |
|---|---|---|
| What seeps out of an open nozzle at 255 °C | 0.6 mm³, two thirds of it in 0.5 s | **Guess**. Hotter plastic is thinner: more and faster, by "thicker when colder" above |
| What a retraction holds back | Its own volume | Geometry. Pulling back 0.8 mm, 1.9 mm³, nothing seeps out below about 300 °C; with 0.4 mm, below 274 °C |
| How a strand hangs | gap × ∛(3ρg · gap · time / 128 · stiffness) | A thick liquid thread, held at both ends, stretching under its own weight. Leaves out the pull of the nozzle, which holds a real bridge up |
| Stiffness of ABS at 255 °C | 8000 Pa·s | **Guess**, chosen so that bridges hang about as far as usual |
| Time a strand stays soft | 17.5 s × thickness² (mm), ÷ (1 + 3 × fan) | Textbook cooling of a thin cylinder in still air, from ABS's density and heat; the fan's 3 is a **guess** |
| How much of a line's width has to rest on the line below | Half | **Judgment**, from the usual rule that walls are fine up to about 45 degrees. With less, a line gets rounder and droops, bit by bit |
| Where it becomes a strand | A fifth of its width past the lower line's edge | **Judgment**: until then the nozzle still presses it against that line |
| Pull of the nozzle on a loose print | 5 mm dragged, 30 mm free, on average | **Guess**. How it turns while pushed is the textbook rule for sliding objects |

What comes out, from `tests/soft.rs`:

| | Result |
|---|---|
| Travels at 255 °C with 0.4 mm of retraction; at 265 °C with 0.8 mm | No threads |
| At 255 °C without retraction | Threads up to 0.1 mm thick |
| At 295 °C with 0.4 mm; without | Up to 0.16; 0.22 mm thick |
| A 10 mm bridge at 255 °C, full fan; no fan | Hangs 0.25; 0.44 mm down |
| A 5 mm bridge, full fan | 0.11 mm |
| Outer walls of a normal print | The same as without the effects |
| A wall that leans, 0.25 mm layers and 0.45 mm lines (`tests/lean.rs`): up to 45 degrees | 0.25 mm thick, droops up to 0.02 mm |
| At 50; 55; 60; 65 degrees | 0.26; 0.27; 0.30; 0.35 mm thick, droops 0.04; 0.07; 0.10; 0.10 mm |
| From 70 degrees | Strands, 0.355 mm |
| Slices of three real jobs, 20,000 moves each | 39 to 109 threads over 3 mm long, under 0.2 mm thick. They're on moves inside the part: these files are sliced to retract only when crossing a wall |

## How it works, in short

- **Positions are exact.** Motor positions are whole numbers of 1/256 steps. Switches and
  `exact_xyz` are worked out for the very time asked. So without roughness, the default, 20 probes
  agree within 0.002 mm. With the roughness in the build files (see Noise) they
  spread over 0.010 mm in the whole simulator; `tests/run_test.py` allows 0.035. The drawn
  `xyz` has the belts' ringing added.
- Springs, flow and beads advance every 0.1 ms, heat every 10 ms. After 0.3 s without steps, ticks
  are skipped.
- **Beads:** a straight stretch of even flow is one bead. A new one starts where the path leaves a
  0.02 mm tolerance, the height changes, or the flow stays 25% off for 0.6 mm. Width comes from
  volume and the height above whatever is underneath. All plastic ends up in a bead or on the nozzle.
- **Leaning walls:** each map cell knows its two latest beads. From those, a line finds the lines below
  that run its way (less than 30 degrees off), and works out exactly how much of its width rests on
  them. The map's own cells are half a line wide, so they alone would make beads flip between resting
  and hanging. Lines that cross, blobs and the bare plate count as before: only what's under the
  nozzle's middle matters.
- **Threads:** a move of 3 mm or more without plastic leaves one thin bead, or three if it's over
  10 mm, if enough seeped out to see. That plastic is then missing at the start of the next line.
- **Sagging** looks up what's underneath in a height map of the plate with 0.25 mm cells, which the
  beads' widths needed anyway. So it's coarse: a hole under 2 mm across is ignored, and so is a droop
  under 0.04 mm, except on leaning walls. A sagging bridge is 2 to 8 straight beads. A line in the air beside another hangs
  from that one, and sags less.

## Contacts

Each completed line or blob goes into a grid of XY tiles as well as the height map. Each tile
records its highest point, so a move above a print can skip the search. A sweep samples the nozzle
path, compares the top and bottom of nearby beads with three concentric shapes, and reports the
first contact until the head clears the material. Open space under a bridge remains open. The
shapes approximate the nozzle, heater block and lower toolhead. All dimensions and tolerances
in [collision.rs](src/collision.rs) are **GUESS** values, shared across printer builds.

For extrusion, the height map identifies nearby lines. Tracking the length of a same-height
overlap near a line's center avoids reporting most seams, crossing infill and adjacent walls.
Plastic that falls from a nozzle standing still above the plate, as when filament loads at a park
spot, lies loose: neither it nor what piles up on it counts as a contact. A lump pressed out right
under the nozzle does.
Brief overlaps, stationary extrusion, fine threads and unfinished beads can escape detection.
Contacts are diagnostic. They do not push plastic aside or damage the head.

## Not modeled

Warping, layers bonding, overhangs that curl up, ringing on Z, more than one extruder motor. When a print
comes loose, everything but the purge line, skirt and threads laid before it moves as one piece, and it
never falls over.
A bead with no length is plastic pushed out with the nozzle standing still, resting on what's below it.
A line with more plastic than fits under the nozzle is 3 mm wide and as tall as it needs to be, so a
purge line can be a ridge 0.5 mm tall.

A bead's `kind` is only unknown, bridge, purge or string: walls and fill can't be told from motion.

## Speed

200,000 steps a second, all seven motors, on a desktop PC: **0.33% of one core**; 0.53% with every
sensor polled at 1 kHz and 60 frames a second. A bead snapshot takes about 1 µs at a million beads.
Slices of three real jobs ran at 0.16 to 0.18% of a core, with 0.62 to 1.23 beads for each
extruding line and the beads' volume within 0.02% of what was extruded.

Seeping and sagging cost nothing measurable in those slices, and add 0.1 to 0.3% more beads. A 5 mm
line costs about 9 µs in all (`cost_of_a_bead` in `src/plastic.rs`), and 12 to 14 where a fifth of the
lines cross gaps. Of that, 1.5 and 3 to 4 µs are for how much of its width rests on the lines below. A
quick look of a vase that's nearly all leaning walls, 1.1 million beads, takes as long as it did without
that (104 and 108 s, one run each), as Klipper is the slow half; `simd`'s half used 42 s of processor
time instead of 40. Printed live, its first 30,000 moves take 0.14% of a core, 0.15% without. The height map takes 12 bytes a cell, 20 MB for a 330 mm plate.
