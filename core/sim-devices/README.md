# sim-devices

The electronic parts wired to a printer's boards. Each hears pin changes from the firmware and
answers as the real chip would. What's physically true comes from the `World`.

`build_device(type, name, pins, params)` makes one from a build file's `[[devices]]` table, and
`parse_pin("octopus:PG6", ...)` reads its pins. `tests/devices.toml` lists every device of a usual printer,
ready to copy. `tests/factory.rs` shows the few lines that turn TOML into devices.

## Types

Pins in *italics* and params with a default may be left out. Anything unknown is refused by name.
`motor`, `heater`, `fan`, `sensor` and `switch` are the machine's numbers (`Id`).

| Type | Pins | Params |
|---|---|---|
| `tmc2209` | `step` `dir` `enable` `uart` *`diag`* | `motor`; `uart_address` 0; `sense_resistor` 0.110 |
| `adxl345` | `cs` `sclk` `mosi` *`miso`* | `axes_map` "x,y,z"; `noise` 1.0 (times the real part's); `rate_error` 0 (0.01 = 1% fast); `seed` 1 |
| `thermistor` | `adc` | `sensor`; `sensor_type` "Generic 3950", or `beta` with `resistance1` and `temperature1` 25; `pullup_resistor` 4700; `inline_resistor` 0; `noise` 0 (converter steps, RMS) |
| `mcu_temperature` | `adc`, always `<board>:ADC_TEMPERATURE` | `sensor`; `chip`, such as "stm32f446xx" |
| `switch`, `endstop` | `signal` | `switch`; `contact` "nc" or "no"; `to` "ground" or "supply"; `board_pull` "up", "down" or "none" |
| `powered_switch`, `tap`, `filament_switch` | `signal` | `switch`; `high_when_triggered` true |
| `button` | `signal` | |
| `encoder` | `a` `b`, in the order of `encoder_pins` | `steps_per_detent` 2; `step_ms` 6 |
| `heater` | `pwm` | `heater`; `active_low` false |
| `fan` | `pwm` *`tachometer`* | `fan`; `active_low` false; `tachometer_ppr` 2 |
| `light` | `pwm` | `active_low` false |
| `beeper` | `pwm` | |
| `neopixel` | `data` | `count` (real LEDs); `color_order` "GRB", or one for each LED, "GRB,GRBW" |
| `uc1701` | `cs` `sclk` `mosi` `a0` *`miso`* *`reset`* | |
| `aht20` | `scl` `sda`, driven by hand (Klipper's software I2C) | `sensor`; `humidity` 20 |
| `slider` | `adc` | `reading`; `at_zero` 0 and `at_one` 1: share of the reference voltage at each end; `noise` 0 (converter steps, RMS) |

- **Pins are written without `!`, `^` or `~`.** Those tell Klipper how to read a wire; how the part
  is wired goes in its params. The first choice listed for `contact`, `to` and `board_pull` is the
  default, and matches the usual endstops: high when triggered.
- `axes_map` takes the same text as `printer.cfg`. The chip is mounted so that map comes out right.
- A filament sensor counts as triggered while filament is in it.

## Commands and status

`control` takes JSON:

| Type | Command |
|---|---|
| `tmc2209` | `{"fault": "none"}`, `"uart_open"`, `"overtemperature"` or `"open_load"`; `{"power_cycle": true}` |
| `thermistor` | `{"fault": "none"}`, `"open"` or `"shorted"` |
| switches | `{"fault": "none"}`, `"open"`, `"stuck_on"` or `"stuck_off"` |
| `heater` | `{"fault": "none"}`, `"open"` or `"stuck_on"` |
| `fan` | `{"fault": "none"}` or `"stopped"` |
| `button` | `{"pressed": true}`, `{"pressed": false}` or `{"click_ms": 100}` |
| `encoder` | `{"turn": 3}`: clicks, clockwise is positive |
| `aht20` | `{"humidity": 40}`; `{"fault": "none"}` or `"open"` |
| `slider` | `{"stuck": true}` or `false`: it jams where it is |

`status_json` follows the browser protocol: a display gives `width`, `height`, `on`, `contrast` and
`pixels`; an LED chain gives a list of `[r, g, b, w]`.

## What the boards must do

- **Start and reset:** every pin starts as `Input(Pull::None)`. When a board resets, send that for
  each of its pins. Heaters, fans and motors then go off, as the real boards' resistors make them.
- **Order:** run a device's `on_event` before any firmware action at a later time. Late is
  tolerated, out of order isn't.
- **Waiting loops need fine time.** `neopixel.c` tells 0 from 1 by a pulse of 200 or 650 ns, so one
  clock read in a busy-wait may move time by 300 ns at most, and those edges must carry the time
  they happen, not the start of the task.
- **Pin direction:** the TMC UART listens and talks on one pin. `gpio_in_reset` must arrive as
  `Input`, and `read_pin` be asked at the exact time of each read. It answers high when quiet,
  since the driver board has its own pull-up. Voron's config asks for none.
- **Shared pins:** give a pin's changes to every device that lists it. When reading, low wins.
- **`None` from `read_pin`:** use the firmware's pull. With no pull either, the wire floats; pick low.
- **Analog:** turn the fraction into counts with `round(fraction * 4095)`, as Klipper divides by
  4095.
- **`debug_read`:** the firmware must return `chip_calibration(chip)`'s 16-bit words at their
  addresses, or the chips' own temperatures come out wrong.
- **Steps** are passed on even while a driver is off. The machine is told about power separately.
- **PWM:** use `on_pwm` for hardware PWM, or `on_pin` edges for software PWM, not both for one pin.

## Simplified

- TMC2209: PWM_SCALE, PWM_AUTO and OTP_READ return fixed, believable values (only `DUMP_TMC` shows
  them). VACTUAL and CoolStep are stored and do nothing. The run current drops to hold at once,
  not in steps, and only DRV_STATUS shows it: `motor_power` always gets the run current.
- StallGuard is a straight line from the machine's load, 510 to 0.
- ADXL345: samples the acceleration at an instant, with no filter. Offset, tap and interrupt pins
  aren't there.
- Fan: PWM doesn't chop the tachometer signal, as it does on boards that switch the fan's ground.
- Software PWM: the machine gets the duty of the last whole cycle, so a change arrives up to one
  cycle late (0.1 s for a heater).

## Tests

`bash tools/rust.sh cargo test -p sim-devices`

The tests act as the firmware. `tests/common/klipper.rs` holds ports of Klipper's C routines, and
`tests/klipper_vectors.json` holds messages, register values and numbers made by running Klipper's
own Python (`klipper_vectors.py`, host commit `0114d72a6`) on that list's config.
