# sim-boards

Loads the firmware libraries and runs them, with the devices and the machine, on one clock.

```rust
let mut sim = Sim::new(boards, devices, world, Speed::Real(1.0));
sim.share_clock(HostClock::create(path)?);        // for Klipper; see firmware/hostclock
sim.run(until, every, |t, bus| { ...; true });    // `bus` reaches the devices and the machine
```

## How it runs

- Each board has a thread, and one **baton** goes round, so only one ever runs. A board runs on
  until its own time passes the next thing that's due elsewhere, then hands over.
- The thread that calls `run` works in **rounds**. Each waits for Klipper, takes in messages,
  lets everything run up to a time, hands out the answers, then sleeps until something is due.
- A round lasts at most 5 ms of simulated time. If real time is further ahead, rounds follow each
  other without sleeping until it's made up for. Beyond 250 ms the rest is dropped: a **pause**.
  `stats()` says how many and why: `simd` working, Linux waking it late, or Klipper.
- A round also ends exactly when one of Klipper's threads has something to do. `simd` wakes it, and
  the next round waits until it's done. So Klipper and the boards mostly take turns, and the time
  Klipper needs counts against the headroom.
- A round ends exactly when a message arrives or an answer has crossed the wire. That keeps
  Klipper's idea of each board's clock right to about a microsecond.
- A board reading its clock may run up to 20 us ahead between pin operations. Every pin operation
  first waits its turn, so its time is exact.

## For devices

- After a reset every pin set up is `Input(Pull::None)`. A pin comes through `on_pin` or `on_pwm`,
  never both.
- When several devices drive a pin, low wins. A clock read costs about 25 ns.
- `debug_read` of the chip's id and calibration comes from `chip.rs`, and has to match
  `sim_devices::chip_calibration`. A test in `simd` checks that.

## Limits

- CAN frames in opposite directions don't hold each other up, and stuffed bits aren't counted.
  Klipper leaves them out too.
- One Klipper per `/run/dw/clock`.
- A program that doesn't read its CAN messages in time misses some, and `simd` says so once. Room for
  about 270 in a row, or as many as Linux allows (`net.core.wmem_max`).
- Libraries hold their state in globals, so each board gets its own copy of the file.

`bash tools/rust.sh cargo test -p sim-boards` covers the scheduler with made-up firmware, and
`tests/real_firmware.rs` two copies of the Octopus's (it needs `firmware/build.sh` first).
