# Ten colors: an EMU on a tall Voron 2.4

What the filament changer is made of, which software to run it with, and what the simulator says
about it. `SIM ten-color`, 330 x 330 x 470 mm, is **a design**: nobody has built it, and nothing here was
tried on a real printer.

**Recommendation: [Happy Hare](https://github.com/moggieuk/Happy-Hare), not AFC.** Reasons
[below](#happy-hare-or-afc).

Facts are from the projects' own files on 2026-12-25, at these commits:

| Project | Commit | License |
|---|---|---|
| [DW-Tas/EMU](https://github.com/DW-Tas/EMU) | `d50fe0c298`, 2026-12-22 | CC BY-NC-SA 4.0 |
| [DW-Tas/Crossbow-Filament-Cutter](https://github.com/DW-Tas/Crossbow-Filament-Cutter) | `5395af65be` | CC BY-NC-SA 4.0 |
| [moggieuk/Happy-Hare](https://github.com/moggieuk/Happy-Hare) | `b7c0a351c8`, v4.3.0, 2026-12-22 | GPL-3.0 |
| [moggieuk/Happy-Hare-Doc](https://github.com/moggieuk/Happy-Hare-Doc) | `357aad3062` | |
| [AFCProject/AFC-Klipper-Add-On](https://github.com/AFCProject/AFC-Klipper-Add-On) (was ArmoredTurtle's) | `c1f6681368`, v1.3.0, 2026-12-05 | GPL-3.0 |
| [Klipper](https://github.com/Klipper3d/klipper) | `c9559fa04e`, v0.14.0, 2026-11-20 | GPL-3.0 |

## What an EMU is

Each lane is a sealed box with its spool, a motor that pushes and pulls the filament, and its own
controller board. The lanes' tubes meet in a combiner, and one tube goes on to the toolhead. There's
no moving selector: only the lane in use turns.

| Part, per lane | What | Source |
|---|---|---|
| Board | **Solo Lane Board (SLB)**: STM32G0B1, CAN on PB8/PB9 at 1 Mbit/s, one motor driver. EBB42 or EBB36 v1.1/1.2 also work | [board setup][e1], [SLB menuconfig][e2] |
| Motor | NEMA17, 23 mm long, 1 A, on a BMG hobbed gear, 1:1. 22.73 mm of filament per turn | [BOM][bom], [Happy Hare][h1] |
| Sensors | A switch before the gear (entry) and one after it (exit), an eject button, and temperature and humidity | [BOM][bom] |
| Lights and air | Four LEDs in the button, one in the box, a 24 V 3010 fan | [BOM][bom], [button board][e3] |
| Drying | **None.** The box is sealed and holds silica gel. The SLB has a 24 V, 5 A output for a heater, which the standard EMU doesn't use | [BOM][bom], Happy Hare's SLB pins |
| Spool | Rests on rollers driven by rubber bands, so unloading winds it back up | [BOM][bom] |
| Size | 92.3 mm wide, 294 mm deep, 330 mm high. Ten in a row: 933 mm wide | Measured in the [five-lane CAD][cad] |

One per changer:

- **Buffer (EMUSync)** between combiner and toolhead: takes up the difference between the lane's
  motor and the extruder. Two versions: two switches, or the **proportional sensor (PSF)**, which
  reads the position over 16 mm. This design uses the PSF. It's wired to the first lane's board.
- **Combiners** are printed: 1, 2, 4 or 8 lanes to one tube.
- **No encoder**, and no sensor in the combiner: EMU's guide has dropped both
  ([wiring][e5]).

[a1]: https://github.com/AFCProject/AFC-Klipper-Add-On/blob/c1f6681368a4ee57bcae98a799870ebb8e329dee/extras/AFC_buffer.py
[a2]: https://github.com/AFCProject/AFC-Klipper-Add-On/blob/c1f6681368a4ee57bcae98a799870ebb8e329dee/extras/AFC_stats.py
[e1]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/docs/software_setup/01-board-setup.md
[e2]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/macros/ukam_menuconfig_templates/config.emu_slb_klipper
[e3]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/PCB%20(recommended%20options)/multi_led_button/ReadMe.md
[e5]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/docs/assembly_wiring/README.md
[e6]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/docs/software_setup/05-slicer-setup.md
[bom]: https://github.com/DW-Tas/EMU/blob/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/docs/sourcing.md
[cad]: https://github.com/DW-Tas/EMU/tree/d50fe0c298b512d9c21fe5e70f17bc96709e18ae/CAD
[h1]: https://github.com/moggieuk/Happy-Hare/tree/b7c0a351c8dec7ff7f0c3a1dfb3b0ca94112703a/installer
[h2]: https://github.com/moggieuk/Happy-Hare-Doc/blob/357aad30621fd238e07e2a5fa8675589b9d49efe/doc/GettingStarted-EMU.md
[h3]: https://github.com/moggieuk/Happy-Hare-Doc/blob/357aad30621fd238e07e2a5fa8675589b9d49efe/doc/Macro-Toolhead-Tip-Cutting.md
[h4]: https://github.com/moggieuk/Happy-Hare-Doc/blob/357aad30621fd238e07e2a5fa8675589b9d49efe/doc/Feature-FlowGuard.md

### Solo Lane Board pins

Happy Hare and AFC agree on all of these.

| Pin | Use | Pin | Use |
|---|---|---|---|
| PB5, PB4, PB7 | Motor step, direction, enable | PA4 | Button LEDs |
| PB6 | Motor driver's serial line | PA2 | Box LED |
| PA1 | Entry switch | PA15 | Box fan |
| PA0 | Exit switch | PA9, PB3, PB12 | Heater fan, heater, its thermistor |
| PB2 | Eject button | PB10, PB11 | Humidity sensor and tag reader (I2C) |
| PA3 | Buffer, proportional (first lane) | PB1, PB0 | Buffer, two switches (first lane) |

### Wiring

- Power and CAN go from the printer to the first lane, and on from lane to lane. The 120 ohm
  terminator goes on the **last** board only; another at the printer's end ([wiring][e5]).
- **Power:** EMU says about 20 W for five lanes and 2 to 2.5 W for each one after that, so about
  33 W for ten. For a 2.4 with 12 lanes it suggests a 350 W supply ([wiring][e5]).

## The toolhead

Original A4T, WristWatch G2 extruder, EBB36 and Crossbow, on a Xol carriage. The changer needs a few
lengths along the filament's path. These come from the parts' CAD, not from a ruler:

| Height above the nozzle's tip | mm | |
|---|---|---|
| Extruder's gears | 94.7 | Seat 66.0, cutter holder 8.2, gears 20.5 above that. Happy Hare lists 96.1 for the same toolhead with a Dragon hotend |
| Crossbow's blade | 70.3 | 0.5 either way |
| Filament's tip when it's cut | 62 | Chosen: 8.3 mm of old color stays behind. EMU advises 5 to 10 |

- **The Crossbow** is a knife blade on a lever. The toolhead drives the lever against an arm on the
  gantry's left end. The arm moves with the gantry, so it works at any Y.
- **Its blade dulls.** The designer says to change it every 3,000 to 4,000 cuts.
- **No probe is chosen.** A Xol carriage can't have Tap. Beacon, Cartographer and Klicky
  all fit. The simulator uses a made-up switch at the nozzle.
- **It fits, by the CAD.** `tools/catalog` moved the whole toolhead over its full travel in the tall
  frame. The closest it gets is 0.6 mm: the A4T's cowling and the left XY joint, at X 0 and Y 125 to
  130. Check that gap by hand. The hotend's real size isn't known yet.

## Happy Hare or AFC

Both run an EMU on Klipper, with the same boards and pins, and either would work.

| | Happy Hare 4.3.0 | AFC 1.3.0 |
|---|---|---|
| EMU | The one EMU was developed on and [its guide][h2] is written for | Its own EMU type, a variant of BoxTurtle's |
| Lanes | 12 in a unit as installed, more with `-g`; several units together | No limit found in its files |
| Solo Lane Board | In its installer's menu | A ready config file |
| Buffer | Proportional or switches | Proportional or switches ([source][a1]) |
| Clogs and tangles | [FlowGuard][h4], on as installed: pauses, and says which of the two it is | Fault detection on the buffer, off until set ([source][a1]) |
| Cutting at the toolhead | [Built in][h3] | Built in |
| Statistics | Times, changes, cuts since the last blade | The same ([source][a2]) |
| Used by | 1,092 stars, 33 open issues | 288 stars, 91 open issues |

**Happy Hare**, because:

1. EMU's own documents, calibration steps and slicer settings are for it. With AFC you'd be
   translating.
2. Its installer sets up an EMU with the proportional buffer in place of an encoder and toolhead
   sensors, including homing to the extruder and telling a clog from a tangle.
3. It has a simulator and tests of its own, so an update can be tried without the printer.
4. Its installer wrote this whole config from [a 30-line list of choices][cc], for 5 lanes and for
   10, with nothing patched.

**Against it:** version 4 is new. 4.1.0 came out on 2026-10-13 and 4.3.0 on 2026-12-22, so pin the
version and don't update in the middle of a big print. AFC is the fallback; the hardware is the same.

[cc]: ../printers/ten-color/changer.config

### When something goes wrong

`emu/fault_print.py` breaks the changer four ways during a two-color print, then does what Happy
Hare's message asks for: fix the cause, `MMU_RECOVER`, load the tool again, `RESUME`.

| Fault | Did Happy Hare notice? | Then |
|---|---|---|
| Spool runs out | Yes, in 4 s, at the lane's entry switch | Old end out, new spool in, print went on |
| Tangled spool | Yes, in 15 s, after 56 mm of filament, by the buffer | Print went on |
| Filament stuck in the lane | Yes, after 70 s, once it had tried the unload twice | Print went on |
| Cutter doesn't cut through | **No** | Nothing, this time. The uncut tip can jam a later load |

### Two things to know before building it

1. **Happy Hare can't tell that a cut failed.** It has no sensor there. It pulls the filament back
   as if it were cut, and the uncut, melted tip can jam that lane at a later load. So change the
   blade on schedule, and when a lane starts to fail at loading, look at the blade first.
2. **As installed, it doesn't notice a tangled spool in time.** `flowguard_max_relief` says how many
   mm the lane may push to make up for a tight filament before Happy Hare pauses. The installer sets
   40. In the simulator, a tangled lane then printed on without plastic to the end of the print.
   This config has **8** (`CONFIG_PARAM_FLOWGUARD_MAX_RELIEF` in [the list of choices][cc]), and the
   same tangle paused the print in 15 s.
   - **The risk is a false alarm:** a pause when nothing is wrong. 8 gave none in 18 changes with ten
     lanes, but simulated filament doesn't drag, stretch or stick in its tube as real filament does.
   - 8 is the default in Happy Hare's own code, its documentation says a proportional buffer like
     this one can have a much lower value than 40, and EMU's guide for version 3 says 2. If a real
     printer pauses for nothing, raise it in steps, to 12 and then 20, and test each by holding the
     spool still by hand.

## Time and waste for each change

`emu/color_print.py` prints small tiles with a prime tower, through unmodified Happy Hare 4.3.0,
Klipper 0.14.0 and the boards' real firmware. Purge volumes are OrcaSlicer 2.5.4's own for the ten
sample colors, plus 60 mm3 for the nozzle's own volume. Heat (265 C) and purge speed
(15 mm3/s) are usual ones for ABS. Averages of changes to lanes already used:

| | Two colors, 4 layers | Ten colors, 2 layers |
|---|---|---|
| Changes finished | 4 of 4 | 18 of 18 |
| Change itself: cut, unload, load | 50 s | 51 s |
| Printing the purge on the tower | 22 s | 24 s |
| **Time per change** | 72 s | **75 s** |
| **Purge per change** | 280 mm3, 0.29 g | **308 mm3, 0.32 g** |

- **For example,** ten colors on each of 100 layers, so 900 changes: about **19 hours** on top of
  the print, and about **290 g** of ABS. With 1.25
  times the flush volumes it's about 340 g and 20 hours, so plan on **300 to 350 g**.
- **Where the time goes:** 27 s cutting and unloading, 17 s loading, the rest moving to and from the
  parking spot. The tube from the lanes to the toolhead is a guess, about 1.3 m, at Happy Hare's own
  speeds.
- **The first use of each lane takes over 2 minutes**, because Happy Hare measures its tube then. Do
  that once for every lane before a real print.
- **By OrcaSlicer's numbers, black to white needs four times the purge of white to black.** Let it
  order the colors.

### How far to trust these numbers

Nobody has built this printer, and no real plastic was measured. Read this before deciding on them.

| Number | Comes from | Trust it? |
|---|---|---|
| Steps, order and waits of a change | **Happy Hare's own behavior**: its real code gave every command | Yes, for version 4.3.0 |
| 51 s for a change | **Simulated.** Happy Hare's speeds for an EMU (250 mm/s in the tube), real Klipper motion, and a **guessed** tube of about 1.3 m | Roughly. Each meter more or less is about 8 s. It assumes the lane motors reach that speed without skipping |
| 24 s on the tower | **Arithmetic**: the purge volume at 15 mm3/s, a usual limit for ABS | Only if the new hotend really melts that much |
| 308 mm3 and 0.32 g of purge | **OrcaSlicer's formula**, which it works out from the colors alone, plus the nozzle's 60 mm3. The simulator only printed what it was told to | An estimate, and maybe a low one: [EMU's guide][e6] calls 1.2 to 1.25 times OrcaSlicer's volume "not unusual" for clean colors, and says 0.7 to 0.8 most likely bleeds |
| Leftover tint | **The simulator's model** of old plastic leaving the hotend, with a guessed melt zone of 80 mm3 and guessed slip at the wall. It agrees with OrcaSlicer's formula within a factor of 2, and neither was checked against plastic | **No.** Good for seeing what bleed looks like, not for choosing a volume |
| 18 changes without a failure | **Simulated** parts that are made right and don't wear | It shows that the settings and the software work together. It says nothing about how often a real EMU jams |

**The tint, for what it's worth:** with OrcaSlicer's volumes, the model still saw one after 5 of 18
changes: yellow to blue (the worst), green to blue, green to orange, and orange to gray and back. It
found none after changes to white or yellow, which get the most purge.

**Measured twice, with the same result.** The table's ten-color print ran on a quiet PC. It ran again
with other printers and builds on the same PC (processor at 26 to 100%, down to
0.2 GB of free memory). All 18 changes finished again, with no retry, timeout or hang, and the times
and waste were the same. It only took longer, 49 s in 50 minutes.

**What would settle the purge** needs no changer. On any printer
with a hotend like the planned one, swap black ABS for white by hand, push it through in steps of 50 mm3, and note when it's clean. Then
do yellow to blue. If that takes twice OrcaSlicer's volumes, so do the waste and the tower's time.

## The CAN bus and its adapter

Ten lane boards and the toolhead's board share one bus at 1,000,000 bit/s. The main board stays on
USB. Measured in the simulator with `emu/can_load.py`, which counts the real firmware's messages for
each simulated second:

| | Average | Busiest tenth of a second |
|---|---|---|
| 5 lanes, heating | 2.8% | 6% |
| 5 lanes, homing and probing | 3.0% | 11% |
| 5 lanes, printing and changing filament | 2.8% | 18% |
| 10 lanes, idle | 3.5% | 9% |
| 10 lanes, heating | 3.6% | 9% |
| 10 lanes, homing and probing | 6.0% | 16% |
| 10 lanes, printing and changing filament | 3.6% | 16% |

An earlier table here was too low, by up to half: it counted real seconds, and the simulator ran
slower than that.

So the bus itself is nearly empty, and it's the boards' regular reports that fill most of it. What
fails first on a real printer is the adapter. A frame can follow the last one after about 0.1 ms, and
an adapter that loses or reorders them does so in the bursts.

**Buy a USB adapter that runs candleLight or Klipper** (a "USB to CAN bridge"), as
[Klipper advises][can]. Don't use an MCP2515 on the Pi's header:

- It can hold two received messages (its datasheet), so in a burst the Pi has to come back for them
  within about 0.2 ms.
- If `bytes_invalid` rises, Klipper calls that [a severe problem that must be fixed][can2]. It comes
  from software or the adapter's driver, never from wiring. More boards would likely make it more
  frequent (a guess).

Then: Linux 6.6 or later, candleLight 2.0 or later, `txqueuelen 128`, and `bytes_invalid` at 0 for a
whole day of heating and moving before the first color print. Terminate the bus at both ends only.

[can]: https://github.com/Klipper3d/klipper/blob/c9559fa04ec6b11fb1a9a1610903546319fcf310/docs/CANBUS.md
[can2]: https://github.com/Klipper3d/klipper/blob/c9559fa04ec6b11fb1a9a1610903546319fcf310/docs/CANBUS_Troubleshooting.md

## OrcaSlicer

The preset builds on OrcaSlicer's own Klipper printer, and adds what a changer with a cutter needs,
following the EMU's [slicer guide][e6].

1. Download the preset for [SIM ten-color](http://127.0.0.1:28000/orca/SIM-ten-color.json) while Ghost Gantry runs. For a
   printer started with `host/sim.py`, `uv run --no-project python emu/orca/preset.py` writes one to `local/orca/`.
2. In OrcaSlicer: File > Import > Import Configs, and pick that file.
3. Choose the printer `SIM ten-color` and your usual ABS profile.
4. Add filaments with the + until there are ten, and give each its real color. **Filament 1 is
   lane 0**, 2 is lane 1, and so on. The colors decide how much is flushed.
5. Open "Flushing volumes", let it calculate, and start with the multiplier at 1. Go to 1.25 if a
   color looks tinted. Below 0.8 most likely bleeds. Set the printer's nozzle volume to the real
   hotend's.
6. In the process settings: prime tower on; "Flush into objects' infill" and "Flush into objects'
   support" off; walls inner/outer/inner, three or more; infill first. That hides color bleed inside.
7. Slice, look at the prime tower's size in the preview, and use "Upload and print".

The preset holds the start and end lines Happy Hare needs, `T[next_extruder]` for a change, and one
extruder with many filaments. It turns off everything OrcaSlicer would do to shape a tip.
**Not tried in OrcaSlicer itself yet.** The print test writes its G-code
in the same form, and Happy Hare takes that.

## The 3D models

| Model (`local/models/`) | From | Shows |
|---|---|---|
| `emu-ten-lanes.glb` | `catalog/emu/assembly.toml` | Ten lanes in a row, from the EMU's five-lane CAD |
| `toolhead-emu.glb` | `catalog/toolhead-emu/assembly.toml` | Xol carriage, A4T, Crossbow, WristWatch G2, EBB36 |

`catalog/emu/changer.json` says what turns in each lane: gear, spool and rollers, with their axes
and radii, and how to work out the angles from `changer.lanes` in simd's frames. The hotend and
the part fans are stand-ins drawn from their sizes, as nobody publishes their CAD.

The spools are the heaviest thing in the ten-lane model, 30% of its triangles, because the EMU's CAD
draws every turn of filament. A plain spool would be the next saving.

## Before building one

- Choose the main board. The config assumes an Octopus v1 (F446).
- Choose a probe: Beacon, Cartographer or Klicky.
- Check that the hotend fits A4T's body, and which thermistor it has.
- Find room for the lanes. Ten in one row are 933 mm wide, 294 mm deep and 330 mm high with spools
  (from the EMU's CAD). That sets the tubes' length, and each meter of tube costs time.
