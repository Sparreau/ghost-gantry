//! The AHT20 humidity and temperature sensor, on two wires that the firmware drives by hand
//! (Klipper's `i2c_software`). Both lines idle high; either side may pull one low.

use serde_json::{json, Value};
use sim_types::{Device, Drive, Id, Ns, Pin, World};

const ADDRESS: u8 = 0x38;
const MEASURE_NS: Ns = 80_000_000;
const BUSY: u8 = 0x80;
/// Calibrated, and the bit the real part also sets.
const READY: u8 = 0x18;

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    /// Until the next start.
    Idle,
    /// The firmware is sending a byte: our address first, then a command.
    Listen { bits: u8, byte: u8, address: bool },
    /// We hold the data line low to say we got it.
    Acknowledge { then_talk: bool },
    /// We're sending bit `bit` of byte `byte`. After eight, the firmware says whether to go on.
    Talk { byte: usize, bit: u8, more: bool },
}

pub struct Aht20 {
    name: String,
    scl: Pin,
    sda: Pin,
    sensor: Id,
    humidity: f64,
    unplugged: bool,
    clock: bool,
    data: bool,
    phase: Phase,
    received: Vec<u8>,
    answer: [u8; 7],
    measured: Option<Ns>,
}

impl Aht20 {
    pub fn new(name: &str, scl: Pin, sda: Pin, sensor: Id, humidity: f64) -> Self {
        Aht20 {
            name: name.into(),
            scl,
            sda,
            sensor,
            humidity,
            unplugged: false,
            clock: true,
            data: true,
            phase: Phase::Idle,
            received: Vec::new(),
            answer: [READY, 0, 0, 0, 0, 0, 0],
            measured: None,
        }
    }

    fn pulls_low(&self) -> bool {
        match self.phase {
            Phase::Acknowledge { .. } => true,
            Phase::Talk { byte, bit, .. } if bit < 8 => {
                self.answer.get(byte).is_some_and(|b| b & (0x80 >> bit) == 0)
            }
            _ => false,
        }
    }

    fn command(&mut self, t: Ns, w: &mut dyn World) {
        if self.received == [0xAC, 0x33, 0x00] {
            self.measured = Some(t + MEASURE_NS);
            // 20 bits each: 0 to 100%, and -50 to 150 C.
            let full = (1u32 << 20) as f64;
            let part = |share: f64| ((share * full).round() as u32).min((1 << 20) - 1);
            let wet = part(self.humidity.clamp(0.0, 100.0) / 100.0);
            let warm = part((w.temperature(t, self.sensor) as f64 + 50.0).clamp(0.0, 200.0) / 200.0);
            let all = ((wet as u64) << 20) | warm as u64;
            for (i, b) in self.answer[1..6].iter_mut().enumerate() {
                *b = (all >> (32 - 8 * i)) as u8;
            }
        }
        self.received.clear();
    }

    fn clock_rises(&mut self) {
        match &mut self.phase {
            Phase::Listen { bits, byte, .. } => {
                *byte = (*byte << 1) | self.data as u8;
                *bits += 1;
            }
            // The firmware holds the line low to ask for another byte.
            Phase::Talk { bit: 8, more, .. } => *more = !self.data,
            _ => {}
        }
    }

    fn clock_falls(&mut self) {
        self.phase = match self.phase {
            Phase::Listen { bits: 8, byte, address: true } => {
                if byte >> 1 == ADDRESS {
                    Phase::Acknowledge { then_talk: byte & 1 == 1 }
                } else {
                    Phase::Idle
                }
            }
            Phase::Listen { bits: 8, byte, address: false } => {
                self.received.push(byte);
                Phase::Acknowledge { then_talk: false }
            }
            Phase::Acknowledge { then_talk: true } => Phase::Talk { byte: 0, bit: 0, more: false },
            Phase::Acknowledge { then_talk: false } => {
                Phase::Listen { bits: 0, byte: 0, address: false }
            }
            Phase::Talk { bit: 8, more: false, .. } => Phase::Idle,
            Phase::Talk { byte, bit: 8, .. } => Phase::Talk { byte: byte + 1, bit: 0, more: false },
            Phase::Talk { byte, bit, more } => Phase::Talk { byte, bit: bit + 1, more },
            other => other,
        };
    }
}

impl Device for Aht20 {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.scl, self.sda]
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, w: &mut dyn World) {
        let high = drive != Drive::Low;
        if pin == self.scl {
            if high && !self.clock {
                self.clock_rises();
            } else if !high && self.clock {
                self.clock_falls();
            }
            self.clock = high;
        } else if pin == self.sda && high != self.data {
            self.data = high;
            if self.clock {
                // Data changes under a high clock only to start or stop.
                self.command(t, w);
                self.phase = if high || self.unplugged {
                    Phase::Idle
                } else {
                    let ready = self.measured.is_none_or(|m| t >= m);
                    self.answer[0] = if ready { READY } else { READY | BUSY };
                    self.answer[6] = crc8(&self.answer[..6]);
                    Phase::Listen { bits: 0, byte: 0, address: true }
                };
            }
        }
    }

    fn read_pin(&mut self, _t: Ns, pin: Pin, _w: &mut dyn World) -> Option<bool> {
        (pin == self.sda && !self.unplugged && self.pulls_low()).then_some(false)
    }

    /// `{"humidity": 40}`, `{"fault": "none" | "open"}`
    fn control(&mut self, _t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        if let Some(h) = command["humidity"].as_f64().filter(|h| (0.0..=100.0).contains(h)) {
            self.humidity = h;
            return Ok(());
        }
        self.unplugged = match command["fault"].as_str() {
            Some("none") => false,
            Some("open") => true,
            _ => return Err(format!("{}: unknown command {command}", self.name)),
        };
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        let fault = if self.unplugged { "open" } else { "none" };
        Some(json!({"humidity": self.humidity, "fault": fault}).to_string())
    }
}

/// The part's checksum. Klipper doesn't read it.
fn crc8(bytes: &[u8]) -> u8 {
    bytes.iter().fold(0xFF, |crc, b| {
        (0..8).fold(crc ^ b, |c, _| if c & 0x80 != 0 { (c << 1) ^ 0x31 } else { c << 1 })
    })
}
