//! ADXL345 accelerometer on SPI (mode 3), with its 32-sample buffer.
//!
//! Follows Klipper's `adxl345.py` and `sensor_adxl345.c`, and the ADXL345 datasheet (rev. E).

use crate::wire::{Rng, SpiEvent, SpiPins, SpiSlave};
use serde_json::json;
use sim_types::{Device, Drive, Ns, Pin, World};
use std::collections::VecDeque;

const DEVID: u8 = 0x00;
const BW_RATE: u8 = 0x2C;
const POWER_CTL: u8 = 0x2D;
const INT_SOURCE: u8 = 0x30;
const DATA_FORMAT: u8 = 0x31;
const DATAX0: u8 = 0x32;
const DATAZ1: u8 = 0x37;
const FIFO_CTL: u8 = 0x38;
const FIFO_STATUS: u8 = 0x39;

const FIFO_SIZE: usize = 32;
/// g per count at the 3.3 V these boards use, the same figures Klipper converts back with.
const G_PER_COUNT: [f64; 3] = [0.003774, 0.003774, 0.003906];
const STANDARD_GRAVITY: f64 = 9.80665;
/// Counts RMS at 100 samples a second. It grows with the square root of the rate.
const NOISE_COUNTS: [f64; 3] = [0.75, 0.75, 1.1];
/// How long the part takes to move the next sample out of its buffer after a read.
const FIFO_SETTLE: Ns = 5_000;
/// Time from switching measurement on to the first sample, plus one sample period.
const TURN_ON: f64 = 1_100_000.0;

pub struct Adxl345 {
    name: String,
    spi: SpiSlave,
    /// For each of the chip's axes: which printer axis it lies along, and its sign.
    mounting: [(usize, f64); 3],
    noise: f64,
    /// Sample period relative to nominal. The part's own clock isn't exact.
    period_scale: f64,
    rng: Rng,
    regs: [u8; 64],
    fifo: VecDeque<[i16; 3]>,
    /// What the data registers show once the buffer is empty.
    latest: [i16; 3],
    fresh: bool,
    overrun: bool,
    /// While measuring: when it started, and how many samples have been taken since.
    measuring: Option<(f64, u64)>,
    last_pop: Option<Ns>,
    // The SPI message in progress.
    command: Option<u8>,
    address: u8,
    reading: Option<[i16; 3]>,
}

impl Adxl345 {
    /// `mounting[i]` says which printer axis (0-2) the chip's axis `i` lies along, and whether
    /// it points the same way (1.0) or the other (-1.0).
    pub fn new(
        name: &str,
        pins: SpiPins,
        mounting: [(usize, f64); 3],
        noise: f64,
        rate_error: f64,
        seed: u64,
    ) -> Self {
        let mut regs = [0; 64];
        regs[DEVID as usize] = 0xE5;
        regs[BW_RATE as usize] = 0x0A;
        Adxl345 {
            name: name.into(),
            spi: SpiSlave::new(pins),
            mounting,
            noise,
            period_scale: 1.0 / (1.0 + rate_error),
            rng: Rng::new(seed),
            regs,
            fifo: VecDeque::with_capacity(FIFO_SIZE),
            latest: [0; 3],
            fresh: false,
            overrun: false,
            measuring: None,
            last_pop: None,
            command: None,
            address: 0,
            reading: None,
        }
    }

    /// Samples a second.
    fn rate(&self) -> f64 {
        3200.0 / (1u32 << (15 - (self.regs[BW_RATE as usize] & 0x0F))) as f64
    }

    /// Nanoseconds between samples.
    fn period(&self) -> f64 {
        1e9 / self.rate() * self.period_scale
    }

    fn next_sample(&self) -> Option<Ns> {
        self.measuring
            .map(|(start, count)| (start + count as f64 * self.period()).ceil() as Ns)
    }

    fn sample(&mut self, w: &mut dyn World, t: Ns) {
        let accel = w.accel(t);
        let format = self.regs[DATA_FORMAT as usize];
        let range = format & 3;
        // Full resolution keeps the same scale at every range; otherwise it's always 10 bits.
        let (shrink, limit) = if format & 1 << 3 != 0 {
            (1.0, 512 << range)
        } else {
            ((1 << range) as f64, 512)
        };
        let noise = self.noise * (self.rate() / 100.0).sqrt();
        let counts = std::array::from_fn(|i| {
            let (axis, sign) = self.mounting[i];
            let g = accel[axis] as f64 * sign / STANDARD_GRAVITY;
            let exact = g / G_PER_COUNT[i] + noise * NOISE_COUNTS[i] * self.rng.normal();
            let count = (exact / shrink).round() as i32;
            let count = count.clamp(-limit, limit - 1);
            if format & 1 << 2 != 0 {
                // Left-justified: the top bit of the range sits in bit 15.
                (count * (32768 / limit)) as i16
            } else {
                count as i16
            }
        });
        self.overrun |= self.fresh;
        self.fresh = true;
        self.latest = counts;
        let samples = self.regs[FIFO_CTL as usize];
        match samples >> 6 {
            0 => {}                                 // bypass: no buffer
            1 if self.fifo.len() == FIFO_SIZE => {} // stop when full
            _ => {
                if self.fifo.len() == FIFO_SIZE {
                    self.fifo.pop_front();
                }
                self.fifo.push_back(counts);
            }
        }
    }

    fn data_registers(&self) -> [i16; 3] {
        self.fifo.front().copied().unwrap_or(self.latest)
    }

    /// The data registers have been read and the next sample moves up.
    fn finish_read(&mut self, t: Ns) {
        if self.reading.take().is_some() {
            self.fresh = false;
            self.overrun = false;
            if let Some(sample) = self.fifo.pop_front() {
                self.last_pop = Some(t);
                if self.fifo.is_empty() {
                    self.latest = sample;
                }
            }
        }
    }

    fn read(&mut self, t: Ns, address: u8) -> u8 {
        match address {
            INT_SOURCE => {
                let watermark = (self.regs[FIFO_CTL as usize] & 0x1F) as usize;
                (self.fresh as u8) << 7
                    | ((watermark > 0 && self.fifo.len() >= watermark) as u8) << 1
                    | self.overrun as u8
            }
            DATAX0..=DATAZ1 => {
                let data = match self.reading {
                    Some(data) => data,
                    None => {
                        let data = self.data_registers();
                        self.reading = Some(data);
                        data
                    }
                };
                let offset = (address - DATAX0) as usize;
                data[offset / 2].to_le_bytes()[offset % 2]
            }
            FIFO_STATUS => {
                // Until the buffer has settled, the sample just read still counts.
                let settling = self.last_pop.is_some_and(|pop| t < pop + FIFO_SETTLE);
                ((self.fifo.len() + settling as usize).min(FIFO_SIZE)) as u8
            }
            _ => self.regs[address as usize],
        }
    }

    fn write(&mut self, t: Ns, address: u8, value: u8) {
        match address {
            DEVID | 0x01..=0x1C | 0x2B | INT_SOURCE | DATAX0..=DATAZ1 | FIFO_STATUS.. => return,
            _ => self.regs[address as usize] = value,
        }
        match address {
            POWER_CTL => {
                let measure = value & 1 << 3 != 0;
                if !measure {
                    self.measuring = None;
                } else if self.measuring.is_none() {
                    self.measuring = Some((t as f64 + TURN_ON + self.period(), 0));
                }
            }
            BW_RATE => {
                if self.measuring.is_some() {
                    self.measuring = Some((t as f64 + self.period(), 0));
                }
            }
            FIFO_CTL if value >> 6 == 0 => self.fifo.clear(),
            _ => {}
        }
    }

    fn on_byte(&mut self, t: Ns, byte: u8) {
        const READ: u8 = 0x80;
        const MULTIPLE: u8 = 0x40;
        let Some(command) = self.command else {
            self.command = Some(byte);
            self.address = byte & 0x3F;
            if byte & READ != 0 {
                let value = self.read(t, self.address);
                self.spi.reply(value);
            }
            return;
        };
        if command & READ == 0 {
            self.write(t, self.address, byte);
        }
        if command & MULTIPLE != 0 {
            if self.address == DATAZ1 {
                self.finish_read(t);
            }
            self.address = (self.address + 1) & 0x3F;
        }
        if command & READ != 0 {
            let value = self.read(t, self.address);
            self.spi.reply(value);
        }
    }
}

impl Device for Adxl345 {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        self.spi.pins().list()
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, _w: &mut dyn World) {
        match self.spi.on_pin(pin, drive) {
            Some(SpiEvent::Byte(byte)) => self.on_byte(t, byte),
            Some(SpiEvent::Selected) => self.command = None,
            Some(SpiEvent::Deselected) => self.finish_read(t),
            None => {}
        }
    }

    fn read_pin(&mut self, _t: Ns, pin: Pin, _w: &mut dyn World) -> Option<bool> {
        if Some(pin) == self.spi.pins().miso {
            self.spi.miso()
        } else {
            None
        }
    }

    fn next_event(&self) -> Option<Ns> {
        self.next_sample()
    }

    fn on_event(&mut self, t: Ns, w: &mut dyn World) {
        while self.next_sample().is_some_and(|at| at <= t) {
            self.sample(w, t);
            if let Some((_, count)) = &mut self.measuring {
                *count += 1;
            }
        }
    }

    fn status_json(&self) -> Option<String> {
        Some(
            json!({
                "measuring": self.measuring.is_some(),
                "rate": self.rate(),
                "buffered": self.fifo.len(),
            })
            .to_string(),
        )
    }
}
