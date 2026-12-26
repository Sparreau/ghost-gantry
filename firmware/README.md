# firmware: Klipper's real microcontroller code, on this PC

| Folder | What |
|---|---|
| `board/` | A Klipper board directory for "a chip inside the simulator". Everything above it (`sched.c`, `stepper.c`, `trsync.c`, `tmcuart.c`, `canserial.c`...) is Klipper's, unpatched |
| `configs/` | Kconfig settings for each chip |
| `out/` | Built libraries and dictionaries, `<version>-<chip>.so` and `.dict`. Not in git |
| `hostclock/` | Puts Klipper's host on simulated time and on `simd`'s CAN buses. **Needed**: see below |
| `proof/` | Runs Klipper's real host against both boards and checks the results |
| `quicklook/` | Works out a whole print in minutes, without the boards: see below |

```
bash firmware/build.sh                                  # every board
bash firmware/build.sh stm32g0b1xx                      # one: a name from configs/
bash firmware/proof/run.sh ready steppers home probe stall load:30   # the boards alone
MACHINE=real bash firmware/proof/run.sh ready home probe page stall  # with the real machine
```

The dictionary reports the real chip's name, clock, pins, reserved pins and buses, because
Klipper's host checks them. `compare_dict.py` compares one with a real build's.

## Klipper's host needs `hostclock`

Build `dw_hostclock.c` (its header has the reasons) and preload it into **klippy only**, not
Moonraker. For boards on CAN, put `can.py` beside `klippy.py`: Klipper then uses `simd`'s bus,
`/run/dw/can0` for `can0`, in place of python-can.

```
cc -O2 -shared -fPIC -o dw_hostclock.so firmware/hostclock/dw_hostclock.c -ldl -lpthread
cp firmware/hostclock/can.py /path/klipper/klippy/
LD_PRELOAD=/path/dw_hostclock.so python klippy.py printer.cfg ...
```

- `simd` must have made `/run/dw/clock` before Klipper starts, or the library does nothing.
  `simd` prints a WARNING if Klipper talks to it without the library.
- Restart both together. Klipper reads the page once. Build both from the same commit: if they
  don't match, or the page can't be used, the library says so on stderr and ends Klipper with an error.
- While any of Klipper's threads works, simulated time stands still, however long that takes. A
  thread is "working" from the moment a message or its timer wakes it until it next waits in
  `poll()` or, for the threads that handle messages, `pthread_cond_wait()`. `simd` wakes a thread
  through a pipe in `/run/dw/clock.wake/` when its time comes.
- `time.sleep()` in Klipper lets simulated time pass, as `reactor.pause` does.
- So `simd` must never wait for Klipper from the thread that calls `Sim::run`: both would wait
  forever. Code in Klipper that waits by spinning on `reactor.monotonic()` sees time creep by 1 us
  per 10,000 looks; use `reactor.pause`.
- `simd` notices Klipper's death by a lock on the page's file, and only then goes on without it.
- `stall` in the proof freezes `simd` for 0.2 s about twice a second. With the library it passes.
  With `NO_CLOCK=1` Klipper shuts down with "Timer too close".
- `busy:150` keeps Klipper's main thread busy for 4 x 150 ms every second while it homes, levels,
  moves and probes. If simulated time ran on meanwhile, that thread would fall 200 ms behind it, more than
  Klipper plans ahead while homing, and add-ons on a loaded PC would trip "Timer too close".
- `probe`, `stall`, `busy`, `restart` and `load` all fail if a height is over 0.002 mm off (0.0026 with the
  real machine, whose homing lands within one microstep). The proof takes Tap's own roughness out of
  the build first. `ROUGH_TAP=1` leaves it in, and then all five fail.

## Quick look

```
bash tools/rust.sh cargo build --release -p simd
uv run --no-project python firmware/quicklook/quicklook.py voron-24 FILE.gcode
uv run --no-project --with numpy,scipy python firmware/quicklook/compare.py 28200 QUICK.dwql printers/voron-24/build.toml
```

The result goes to `local/quicklook/<printer>/`. docs/architecture.md has its format.
Klipper's batch mode writes what it would send each board, and `simd quicklook` turns the steps into motor
positions and drives `sim-machine` with them.

- Batch output has no times, and its clocks start again from zero every 24 s (180 MHz) or 67 s (64 MHz).
  `dw_quicklook.py`, an add-on that only this loads, marks each flush with the full clock, and writes down
  what the output doesn't say: temperatures, layers, places in the file, and where homing ended.
- A homing or probing move goes to its far end in batch mode. Its steps are left out, and the nozzle
  is put where Klipper then believes it is.
- `compare.py` holds a live print and a quick look of the same file against each other. The plate's shape
  is taken off the live heights the way Klipper's mesh put it on, fading out between 1 and 5 mm.

  | ABS slices on a 330 mm Voron 2.4's config | 8 layers, before plastic sagged | 26 layers with bridges |
  |---|---|---|
  | Plastic in lines | 0.06% apart | 0.01% apart |
  | Within 0.1 mm of each other | 99.7% (median 0.002 mm) | 99.8% (median 0.001 mm) |
  | Width within 0.05 mm | 98.4% | 98.2% |
  | Height, 99% within | 0.012 mm | 0.008 mm |
  | Same type | not compared: those live beads had no types | 99.8% |
  | Threads | not compared | 609 and 610, 1.7% apart in plastic |
  | Sagging lines | none | 0.005 mm apart in height, 95% within 0.05 mm |

  The rest is where beads split around sharp corners.

  The live print also follows the saved bed mesh, which quick look leaves out: its first layer can come out
  higher or lower by what the mesh says at the point where the printer homes.
- Klipper is the slow half: a 1.5 million move file (52 MB, 14.3 h of print, 1.29 million beads, 109 MB of
  result) takes 2 min 42 s, of which batch mode by itself takes 2 min 40 s. It's one thread, at about
  9,400 moves a second.
- Klipper holds 32 MB of its own, however long the file. Unpatched it kept 250 bytes a move (559 MB for 2.2
  million), as no board ever confirms a message: see `free-sent-messages.patch`. `simd quicklook` needs
  about 40 bytes a bead.
- **The longest file tried, 17.3 million moves and 58 hours, hasn't been seen to finish.** The run was stopped
  after 4.8 minutes for lack of memory on the PC: 10 hours of the print, 1.94 million beads, about 8,000 a
  second. *Worked out* for all of it, not measured: 25 to 35 minutes, 0.7 GB for `simd` and a result of 1.2 GB.
- Inner beads don't have to be left out. They're 73% of that file's moves, or 0.4 GB, but the page's own bench
  draws all 16.9 million at 10 ms a frame, 14 ms cut open, with 1.2 to 1.6 GB on the graphics card.
- Not the same as live: homing, leveling, heating, the plate's shape, a filament changer, faults, and
  anything that depends on timing.

## Another chip

Add `configs/<chip>.config` and, if it's a new family, its registers in `board/chip.h` and its
tables from Klipper's `src/stm32`. Then its calibration in `sim_devices::chip_calibration`.

## Not simulated

Hardware I2C and SDIO: a board told to use them shuts down and says so. Watchdog, flash, USB details.
A command that never returns blocks the simulation, as a real one would block its chip.
