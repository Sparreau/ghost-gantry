//! A magnet over a Hall sensor that tells where a part is, such as the slider of a filament buffer
//! (the proportional sync-feedback sensor, PSF).

use crate::wire::Rng;
use serde_json::{json, Value};
use sim_types::{Device, Id, Ns, Pin, World};

pub struct Slider {
    name: String,
    pin: Pin,
    reading: Id,
    /// Share of the reference voltage at each end of the travel.
    ends: [f64; 2],
    /// Converter steps, RMS.
    noise: f64,
    rng: Rng,
    stuck: Option<f64>,
    last: f64,
}

impl Slider {
    pub fn new(name: &str, pin: Pin, reading: Id, ends: [f64; 2], noise: f64) -> Self {
        Slider { name: name.into(), pin, reading, ends, noise, rng: Rng::new(reading as u64 + 1), stuck: None, last: 0.0 }
    }
}

impl Device for Slider {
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
        let at = self.stuck.unwrap_or_else(|| w.reading(t, self.reading) as f64);
        self.last = at;
        let [from, to] = self.ends;
        let mut v = from + (to - from) * at;
        if self.noise > 0.0 {
            v += self.noise / 4095.0 * self.rng.normal();
        }
        Some(v.clamp(0.0, 1.0) as f32)
    }

    /// `{"stuck": true | false}`: the slider jams where it is.
    fn control(&mut self, _t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        self.stuck = match command["stuck"].as_bool() {
            Some(true) => Some(self.last),
            Some(false) => None,
            None => return Err(format!("{}: unknown command {command}", self.name)),
        };
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        Some(json!({"at": self.last, "stuck": self.stuck.is_some()}).to_string())
    }
}
