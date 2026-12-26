//! Temperature sensors read through an analog pin.

use crate::wire::Rng;
use serde_json::{json, Value};
use sim_types::{BoardId, Device, Id, Ns, Pin, World};

const KELVIN: f64 = 273.15;

/// Resistance against temperature, as Klipper models it (`thermistor.py`): Steinhart-Hart from
/// three points, or a beta value from one.
#[derive(Clone, Copy, Debug)]
pub struct ThermistorCurve {
    c1: f64,
    c2: f64,
    c3: f64,
}

impl ThermistorCurve {
    /// `(degrees C, ohms)` pairs.
    pub fn from_points(points: [(f64, f64); 3]) -> Self {
        let [(t1, r1), (t2, r2), (t3, r3)] = points;
        let inv = |t: f64| 1.0 / (t + KELVIN);
        let (l1, l2, l3) = (r1.ln(), r2.ln(), r3.ln());
        let (inv12, inv13) = (inv(t1) - inv(t2), inv(t1) - inv(t3));
        let (l12, l13) = (l1 - l2, l1 - l3);
        let (cube12, cube13) = (l1.powi(3) - l2.powi(3), l1.powi(3) - l3.powi(3));
        let c3 = (inv12 - inv13 * l12 / l13) / (cube12 - cube13 * l12 / l13);
        if c3 <= 0.0 {
            return Self::from_beta(t1, r1, l13 / inv13);
        }
        let c2 = (inv12 - c3 * cube12) / l12;
        ThermistorCurve {
            c1: inv(t1) - c2 * l1 - c3 * l1.powi(3),
            c2,
            c3,
        }
    }

    pub fn from_beta(t1: f64, r1: f64, beta: f64) -> Self {
        let c2 = 1.0 / beta;
        ThermistorCurve {
            c1: 1.0 / (t1 + KELVIN) - c2 * r1.ln(),
            c2,
            c3: 0.0,
        }
    }

    /// Klipper's name for a sensor type, such as `Generic 3950`.
    pub fn named(kind: &str) -> Option<Self> {
        // From Klipper's `temperature_sensors.cfg`.
        Some(match kind {
            "Generic 3950" => {
                Self::from_points([(25.0, 100_000.0), (150.0, 1_770.0), (250.0, 230.0)])
            }
            _ => return None,
        })
    }

    pub fn ohms(&self, celsius: f64) -> f64 {
        let inverse = 1.0 / (celsius + KELVIN).max(1.0);
        let ln_r = if self.c3 == 0.0 {
            (inverse - self.c1) / self.c2
        } else {
            // Cardano's formula, as in Klipper's `calc_adc`.
            let y = (self.c1 - inverse) / (2.0 * self.c3);
            let x = ((self.c2 / (3.0 * self.c3)).powi(3) + y * y).sqrt();
            (x - y).cbrt() - (x + y).cbrt()
        };
        ln_r.exp()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    None,
    /// A broken wire: the pull-up takes the pin to the top.
    Open,
    /// The two wires touch: the pin sits at 0.
    Shorted,
}

/// A thermistor to ground with the board's pull-up resistor.
pub struct Thermistor {
    name: String,
    pin: Pin,
    sensor: Id,
    curve: ThermistorCurve,
    pullup: f64,
    inline: f64,
    noise: f64,
    rng: Rng,
    fault: Fault,
    last: Option<f32>,
}

impl Thermistor {
    /// Resistances in ohms. `noise` is RMS, in steps of a 12-bit converter.
    pub fn new(
        name: &str,
        pin: Pin,
        sensor: Id,
        curve: ThermistorCurve,
        pullup: f64,
        inline: f64,
        noise: f64,
    ) -> Self {
        Thermistor {
            name: name.into(),
            pin,
            sensor,
            curve,
            pullup,
            inline,
            noise,
            rng: Rng::new(sensor as u64 + 1),
            fault: Fault::None,
            last: None,
        }
    }
}

impl Device for Thermistor {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }

    fn read_adc(&mut self, t: Ns, pin: Pin, w: &mut dyn World) -> Option<f32> {
        if pin != self.pin {
            return None;
        }
        let value = match self.fault {
            Fault::Open => 1.0,
            Fault::Shorted => 0.0,
            Fault::None => {
                let ohms = self.curve.ohms(w.temperature(t, self.sensor) as f64) + self.inline;
                let mut value = ohms / (self.pullup + ohms);
                if self.noise > 0.0 {
                    value += self.noise / 4095.0 * self.rng.normal();
                }
                value.clamp(0.0, 1.0) as f32
            }
        };
        self.last = Some(value);
        Some(value)
    }

    /// `{"fault": "none" | "open" | "shorted"}`
    fn control(&mut self, _t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        self.fault = match command["fault"].as_str() {
            Some("none") => Fault::None,
            Some("open") => Fault::Open,
            Some("shorted") => Fault::Shorted,
            _ => return Err(format!("{}: unknown command {command}", self.name)),
        };
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        let fault = match self.fault {
            Fault::None => "none",
            Fault::Open => "open",
            Fault::Shorted => "shorted",
        };
        Some(json!({"fault": fault, "adc": self.last}).to_string())
    }
}

/// `(address, value)` of a 16-bit factory calibration word. Klipper reads these with `debug_read
/// order=1` to scale the chip's own temperature sensor (`temperature_mcu.py`). The values are
/// typical ones from the chips' datasheets; `McuTemperature` is built on the same numbers.
pub const STM32F4_TS_CAL_30: (u32, u16) = (0x1FFF_7A2C, 959);
/// See [`STM32F4_TS_CAL_30`]. Taken at 110 C.
pub const STM32F4_TS_CAL_110: (u32, u16) = (0x1FFF_7A2E, 1207);
/// See [`STM32F4_TS_CAL_30`]. The G0's are measured with a 3.0 V reference.
pub const STM32G0_TS_CAL_30: (u32, u16) = (0x1FFF_75A8, 1037);
/// See [`STM32G0_TS_CAL_30`]. Taken at 130 C.
pub const STM32G0_TS_CAL_130: (u32, u16) = (0x1FFF_75CA, 1379);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Chip {
    Stm32f4,
    Stm32g0,
}

impl Chip {
    /// From Klipper's `MCU` constant, such as `stm32f446xx`.
    pub fn from_name(name: &str) -> Option<Self> {
        if name.starts_with("stm32f4") {
            Some(Chip::Stm32f4)
        } else if name.starts_with("stm32g0") {
            Some(Chip::Stm32g0)
        } else {
            None
        }
    }
}

/// The calibration words the firmware's `debug_read` must return for this chip.
pub fn chip_calibration(chip: Chip) -> [(u32, u16); 2] {
    match chip {
        Chip::Stm32f4 => [STM32F4_TS_CAL_30, STM32F4_TS_CAL_110],
        Chip::Stm32g0 => [STM32G0_TS_CAL_30, STM32G0_TS_CAL_130],
    }
}

/// The pin number Klipper gives the chip's internal sensor on STM32: 0xFE.
pub fn mcu_temperature_pin(board: BoardId) -> Pin {
    Pin {
        board,
        port: 0xFE / 16,
        num: 0xFE % 16,
    }
}

/// The temperature sensor inside the board's own chip.
pub struct McuTemperature {
    name: String,
    pin: Pin,
    sensor: Id,
    chip: Chip,
}

impl McuTemperature {
    pub fn new(name: &str, board: BoardId, sensor: Id, chip: Chip) -> Self {
        McuTemperature {
            name: name.into(),
            pin: mcu_temperature_pin(board),
            sensor,
            chip,
        }
    }
}

impl Device for McuTemperature {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }

    fn read_adc(&mut self, t: Ns, pin: Pin, w: &mut dyn World) -> Option<f32> {
        if pin != self.pin {
            return None;
        }
        let [(_, low), (_, high)] = chip_calibration(self.chip);
        // The board runs at 3.3 V; the G0's words were taken at 3.0 V.
        let (span, scale) = match self.chip {
            Chip::Stm32f4 => (80.0, 1.0),
            Chip::Stm32g0 => (100.0, 3.0 / 3.3),
        };
        let per_degree = (high as f64 - low as f64) / span;
        let celsius = w.temperature(t, self.sensor) as f64;
        let counts = (low as f64 + (celsius - 30.0) * per_degree) * scale;
        Some((counts / 4095.0).clamp(0.0, 1.0) as f32)
    }
}
