//! Builds devices from the `[[devices]]` tables of a printer's build file.

use crate::*;
use serde_json::Value;
use sim_types::{BoardId, Device, Id, Pin};
use std::collections::{BTreeMap, BTreeSet};

/// What each pin does for the device, such as `step`, and where it is.
pub type Pins = BTreeMap<String, Pin>;
/// Settings as JSON values. A TOML table converts with `serde_json::to_value`.
pub type Params = serde_json::Map<String, Value>;

/// Reads a pin written as in `printer.cfg`: `octopus:PG6`, or `ebb:ADC_TEMPERATURE` for the chip's
/// own sensor. `board` finds a board by its name in the build file.
pub fn parse_pin(text: &str, board: impl Fn(&str) -> Option<BoardId>) -> Result<Pin, String> {
    let bad = |why: &str| format!("pin {text:?}: {why}");
    let text = text.trim();
    if text.starts_with(['!', '^', '~']) {
        return Err(bad(
            "leave out !, ^ and ~. How a part is wired goes in its params",
        ));
    }
    let (name, pin) = text.split_once(':').ok_or(bad("no board name"))?;
    let board = board(name.trim()).ok_or(bad("no such board"))?;
    let pin = pin.trim();
    if pin == "ADC_TEMPERATURE" {
        return Ok(mcu_temperature_pin(board));
    }
    let mut chars = pin.chars();
    let port = match (chars.next(), chars.next()) {
        (Some('P'), Some(port @ 'A'..='K')) => port as u8 - b'A',
        _ => return Err(bad("expected a name such as PG6")),
    };
    match chars.as_str().parse() {
        Ok(num @ 0..=15) => Ok(Pin { board, port, num }),
        _ => Err(bad("the number must be 0 to 15")),
    }
}

/// Builds one device. Every pin and param is checked: one that's missing, unknown or out of range
/// is an error that names the device. `README.md` lists the types.
pub fn build_device(
    kind: &str,
    name: &str,
    pins: &Pins,
    params: &Params,
) -> Result<Box<dyn Device>, String> {
    let mut args = Args {
        pins,
        params,
        known_pins: BTreeSet::new(),
        known_params: BTreeSet::new(),
    };
    let build = TYPES
        .iter()
        .find(|(names, _)| names.contains(&kind))
        .map(|(_, build)| build)
        .ok_or_else(|| format!("{name}: unknown device type {kind:?}"))?;
    build(name, &mut args)
        .and_then(|device| args.finish().map(|()| device))
        .map_err(|error| format!("{name} ({kind}): {error}"))
}

type Built = Result<Box<dyn Device>, String>;
type Build = fn(&str, &mut Args) -> Built;

const TYPES: &[(&[&str], Build)] = &[
    (&["tmc2209"], tmc2209),
    (&["adxl345"], adxl345),
    (&["thermistor"], thermistor),
    (&["mcu_temperature"], mcu_temperature),
    (&["switch", "endstop"], switch),
    (
        &["powered_switch", "tap", "filament_switch"],
        powered_switch,
    ),
    (&["button"], button),
    (&["encoder"], encoder),
    (&["heater"], heater),
    (&["fan"], fan),
    (&["light"], light),
    (&["beeper"], beeper),
    (&["neopixel"], neopixel),
    (&["uc1701"], uc1701),
    (&["aht20"], aht20),
    (&["slider"], slider),
];

fn tmc2209(name: &str, a: &mut Args) -> Built {
    let pins = Tmc2209Pins {
        step: a.pin("step")?,
        dir: a.pin("dir")?,
        enable: a.pin("enable")?,
        uart: a.pin("uart")?,
        diag: a.optional_pin("diag"),
    };
    let motor = a.id("motor")?;
    let address = a.number("uart_address", Some(0.0), 0.0..=3.0)? as u8;
    let sense_resistor = a.number("sense_resistor", Some(0.110), 0.01..=1.0)?;
    Ok(Box::new(Tmc2209::new(
        name,
        pins,
        motor,
        address,
        sense_resistor as f32,
    )))
}

fn spi_pins(a: &mut Args) -> Result<SpiPins, String> {
    Ok(SpiPins {
        cs: a.pin("cs")?,
        sclk: a.pin("sclk")?,
        mosi: a.pin("mosi")?,
        miso: a.optional_pin("miso"),
    })
}

fn adxl345(name: &str, a: &mut Args) -> Built {
    let pins = spi_pins(a)?;
    let mounting = parse_axes_map(&a.text("axes_map", Some("x,y,z"))?)?;
    let noise = a.number("noise", Some(1.0), 0.0..=100.0)?;
    let rate_error = a.number("rate_error", Some(0.0), -0.2..=0.2)?;
    let seed = a.number("seed", Some(1.0), 0.0..=1e9)? as u64;
    Ok(Box::new(Adxl345::new(
        name, pins, mounting, noise, rate_error, seed,
    )))
}

/// Klipper's `axes_map` says which chip axis to read for each printer axis. This turns it around:
/// how the chip must sit for that map to be right.
fn parse_axes_map(text: &str) -> Result<[(usize, f64); 3], String> {
    let bad = || format!("bad axes_map {text:?}");
    let mut mounting = [None; 3];
    let axes: Vec<_> = text.split(',').map(str::trim).collect();
    if axes.len() != 3 {
        return Err(bad());
    }
    for (printer_axis, axis) in axes.into_iter().enumerate() {
        let (sign, axis) = axis.strip_prefix('-').map_or((1.0, axis), |a| (-1.0, a));
        let chip_axis = ["x", "y", "z"]
            .iter()
            .position(|&a| a == axis)
            .ok_or_else(bad)?;
        mounting[chip_axis] = Some((printer_axis, sign));
    }
    match mounting {
        [Some(x), Some(y), Some(z)] => Ok([x, y, z]),
        _ => Err(bad()),
    }
}

fn thermistor(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("adc")?;
    let sensor = a.id("sensor")?;
    let curve = if a.has("beta") {
        ThermistorCurve::from_beta(
            a.number("temperature1", Some(25.0), -273.0..=1000.0)?,
            a.number("resistance1", None, 1.0..=1e9)?,
            a.number("beta", None, 1.0..=1e5)?,
        )
    } else {
        let kind = a.text("sensor_type", Some("Generic 3950"))?;
        ThermistorCurve::named(&kind).ok_or(format!("unknown sensor_type {kind:?}"))?
    };
    let pullup = a.number("pullup_resistor", Some(4700.0), 1.0..=1e7)?;
    let inline = a.number("inline_resistor", Some(0.0), 0.0..=1e7)?;
    let noise = a.number("noise", Some(0.0), 0.0..=100.0)?;
    Ok(Box::new(Thermistor::new(
        name, pin, sensor, curve, pullup, inline, noise,
    )))
}

fn mcu_temperature(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("adc")?;
    if pin != mcu_temperature_pin(pin.board) {
        return Err("pin \"adc\" must be the board's ADC_TEMPERATURE".into());
    }
    let sensor = a.id("sensor")?;
    let chip = a.text("chip", None)?;
    let chip = Chip::from_name(&chip).ok_or(format!("unknown chip {chip:?}"))?;
    Ok(Box::new(McuTemperature::new(name, pin.board, sensor, chip)))
}

fn switch(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("signal")?;
    let id = a.id("switch")?;
    let wiring = SwitchWiring::Contacts {
        contact: a.choice(
            "contact",
            "nc",
            &[
                ("nc", Contact::NormallyClosed),
                ("no", Contact::NormallyOpen),
            ],
        )?,
        to_supply: a.choice("to", "ground", &[("ground", false), ("supply", true)])?,
        board_pull: a.choice(
            "board_pull",
            "up",
            &[("up", Some(true)), ("down", Some(false)), ("none", None)],
        )?,
    };
    Ok(Box::new(Switch::new(name, pin, id, wiring)))
}

fn powered_switch(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("signal")?;
    let id = a.id("switch")?;
    let wiring = SwitchWiring::Powered {
        high_when_triggered: a.flag("high_when_triggered", true)?,
    };
    Ok(Box::new(Switch::new(name, pin, id, wiring)))
}

fn button(name: &str, a: &mut Args) -> Built {
    Ok(Box::new(Button::new(name, a.pin("signal")?)))
}

fn encoder(name: &str, a: &mut Args) -> Built {
    let (pin_a, pin_b) = (a.pin("a")?, a.pin("b")?);
    let steps = a.number("steps_per_detent", Some(2.0), 1.0..=4.0)? as u32;
    let step_ms = a.number("step_ms", Some(6.0), 0.1..=1000.0)?;
    Ok(Box::new(Encoder::new(
        name,
        pin_a,
        pin_b,
        steps,
        (step_ms * 1e6) as u64,
    )))
}

fn heater(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("pwm")?;
    let id = a.id("heater")?;
    let active_low = a.flag("active_low", false)?;
    Ok(Box::new(Heater::new(name, pin, id, active_low)))
}

fn fan(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("pwm")?;
    let id = a.id("fan")?;
    let active_low = a.flag("active_low", false)?;
    let mut fan = Fan::new(name, pin, id, active_low);
    if let Some(tach) = a.optional_pin("tachometer") {
        let pulses = a.number("tachometer_ppr", Some(2.0), 1.0..=100.0)?;
        fan = fan.with_tachometer(tach, pulses as f32);
    }
    Ok(Box::new(fan))
}

fn light(name: &str, a: &mut Args) -> Built {
    let active_low = a.flag("active_low", false)?;
    Ok(Box::new(Light::new(name, a.pin("pwm")?, active_low)))
}

fn beeper(name: &str, a: &mut Args) -> Built {
    Ok(Box::new(Beeper::new(name, a.pin("pwm")?)))
}

fn neopixel(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("data")?;
    let count = a.number("count", None, 1.0..=1000.0)? as usize;
    let order = a.text("color_order", Some("GRB"))?;
    let mut orders: Vec<String> = order.split(',').map(|o| o.trim().into()).collect();
    if orders.len() == 1 {
        orders = vec![order; count];
    }
    if orders.len() != count {
        return Err("color_order must be one order, or one for each LED".into());
    }
    Ok(Box::new(Neopixel::new(name, pin, &orders)?))
}

fn uc1701(name: &str, a: &mut Args) -> Built {
    let pins = Uc1701Pins {
        spi: spi_pins(a)?,
        a0: a.pin("a0")?,
        reset: a.optional_pin("reset"),
    };
    Ok(Box::new(Uc1701::new(name, pins)))
}

fn aht20(name: &str, a: &mut Args) -> Built {
    let (scl, sda) = (a.pin("scl")?, a.pin("sda")?);
    let sensor = a.id("sensor")?;
    let humidity = a.number("humidity", Some(20.0), 0.0..=100.0)?;
    Ok(Box::new(Aht20::new(name, scl, sda, sensor, humidity)))
}

fn slider(name: &str, a: &mut Args) -> Built {
    let pin = a.pin("adc")?;
    let reading = a.id("reading")?;
    let ends = [
        a.number("at_zero", Some(0.0), 0.0..=1.0)?,
        a.number("at_one", Some(1.0), 0.0..=1.0)?,
    ];
    let noise = a.number("noise", Some(0.0), 0.0..=100.0)?;
    Ok(Box::new(Slider::new(name, pin, reading, ends, noise)))
}

/// The pins and params given, and which of them the device asked for.
struct Args<'a> {
    pins: &'a Pins,
    params: &'a Params,
    known_pins: BTreeSet<&'static str>,
    known_params: BTreeSet<&'static str>,
}

impl Args<'_> {
    fn optional_pin(&mut self, role: &'static str) -> Option<Pin> {
        self.known_pins.insert(role);
        self.pins.get(role).copied()
    }

    fn pin(&mut self, role: &'static str) -> Result<Pin, String> {
        self.optional_pin(role)
            .ok_or(format!("pin {role:?} is missing"))
    }

    fn has(&self, key: &str) -> bool {
        self.params.contains_key(key)
    }

    fn param(&mut self, key: &'static str) -> Option<&Value> {
        self.known_params.insert(key);
        self.params.get(key)
    }

    fn number(
        &mut self,
        key: &'static str,
        default: Option<f64>,
        range: std::ops::RangeInclusive<f64>,
    ) -> Result<f64, String> {
        let value = match (self.param(key), default) {
            (Some(value), _) => value.as_f64(),
            (None, Some(default)) => return Ok(default),
            (None, None) => return Err(format!("param {key:?} is missing")),
        };
        value.filter(|v| range.contains(v)).ok_or(format!(
            "param {key:?} must be a number from {} to {}",
            range.start(),
            range.end()
        ))
    }

    /// The number of a motor, heater, sensor, fan or switch in the machine.
    fn id(&mut self, key: &'static str) -> Result<Id, String> {
        match self.param(key).map(|v| v.as_u64().map(Id::try_from)) {
            Some(Some(Ok(id))) => Ok(id),
            Some(_) => Err(format!("param {key:?} must be a whole number")),
            None => Err(format!("param {key:?} is missing")),
        }
    }

    fn text(&mut self, key: &'static str, default: Option<&str>) -> Result<String, String> {
        match (self.param(key), default) {
            (Some(Value::String(text)), _) => Ok(text.clone()),
            (Some(_), _) => Err(format!("param {key:?} must be text")),
            (None, Some(default)) => Ok(default.into()),
            (None, None) => Err(format!("param {key:?} is missing")),
        }
    }

    fn flag(&mut self, key: &'static str, default: bool) -> Result<bool, String> {
        self.param(key)
            .map_or(Some(default), Value::as_bool)
            .ok_or(format!("param {key:?} must be true or false"))
    }

    fn choice<T: Copy>(
        &mut self,
        key: &'static str,
        default: &str,
        choices: &[(&str, T)],
    ) -> Result<T, String> {
        let text = self.text(key, Some(default))?;
        choices
            .iter()
            .find(|(name, _)| *name == text)
            .map(|&(_, value)| value)
            .ok_or_else(|| {
                let names: Vec<_> = choices.iter().map(|(name, _)| *name).collect();
                format!("param {key:?} must be one of {}", names.join(", "))
            })
    }

    fn finish(&self) -> Result<(), String> {
        for role in self.pins.keys() {
            if !self.known_pins.contains(role.as_str()) {
                return Err(format!("unknown pin {role:?}"));
            }
        }
        for key in self.params.keys() {
            if !self.known_params.contains(key.as_str()) {
                return Err(format!("unknown param {key:?}"));
            }
        }
        Ok(())
    }
}
