//! Wire-level helpers shared by the devices.

use sim_types::{Drive, Ns, Pin, Pull};

/// The level on a line that only the firmware drives. `floating` is what it reads when the
/// firmware lets go of it and sets no pull.
pub fn level(drive: Drive, floating: bool) -> bool {
    match drive {
        Drive::Low => false,
        Drive::High => true,
        Drive::Input(Pull::Up) => true,
        Drive::Input(Pull::Down) => false,
        Drive::Input(Pull::None) => floating,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SpiPins {
    pub cs: Pin,
    pub sclk: Pin,
    pub mosi: Pin,
    pub miso: Option<Pin>,
}

impl SpiPins {
    pub fn list(&self) -> Vec<Pin> {
        let mut pins = vec![self.cs, self.sclk, self.mosi];
        pins.extend(self.miso);
        pins
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpiEvent {
    Selected,
    /// Eight bits have arrived. Call `reply` to set what goes out with the next eight.
    Byte(u8),
    Deselected,
}

/// The chip's end of an SPI bus in mode 0 or 3: data is taken on the rising clock edge and put out
/// on the falling one. Chip select is active low.
pub struct SpiSlave {
    pins: SpiPins,
    selected: bool,
    sclk: bool,
    mosi: bool,
    bits: u8,
    shift_in: u8,
    shift_out: u8,
    out: bool,
}

impl SpiSlave {
    pub fn new(pins: SpiPins) -> Self {
        SpiSlave {
            pins,
            selected: false,
            sclk: false,
            mosi: false,
            bits: 0,
            shift_in: 0,
            shift_out: 0,
            out: false,
        }
    }

    pub fn pins(&self) -> SpiPins {
        self.pins
    }

    pub fn on_pin(&mut self, pin: Pin, drive: Drive) -> Option<SpiEvent> {
        if pin == self.pins.mosi {
            self.mosi = level(drive, self.mosi);
        } else if pin == self.pins.cs {
            // The board holds chip select high until the firmware takes the pin.
            let selected = !level(drive, true);
            if selected != self.selected {
                self.selected = selected;
                self.bits = 0;
                self.shift_out = 0;
                self.out = false;
                return Some(if selected {
                    SpiEvent::Selected
                } else {
                    SpiEvent::Deselected
                });
            }
        } else if pin == self.pins.sclk {
            let clock = level(drive, self.sclk);
            if clock == self.sclk {
                return None;
            }
            self.sclk = clock;
            if !self.selected {
                return None;
            }
            if clock {
                self.shift_in = self.shift_in << 1 | self.mosi as u8;
                self.bits += 1;
                if self.bits == 8 {
                    self.bits = 0;
                    self.shift_out = 0;
                    return Some(SpiEvent::Byte(self.shift_in));
                }
            } else {
                self.out = self.shift_out & 0x80 != 0;
                self.shift_out <<= 1;
            }
        }
        None
    }

    /// Set the byte that goes out during the next eight clocks.
    pub fn reply(&mut self, byte: u8) {
        self.shift_out = byte;
    }

    /// Level on MISO, or `None` while the chip isn't selected and lets go of the line.
    pub fn miso(&self) -> Option<bool> {
        self.selected.then_some(self.out)
    }
}

/// Cycles longer than this are treated as plain switching on and off.
const MAX_PWM_PERIOD: Ns = 1_000_000_000;

/// Turns the edges of a software PWM signal into a duty.
///
/// Until one whole cycle has been seen the output follows the pin (0 or 1), which is what the
/// wire is really doing. After that it's the measured average. A pin that stops toggling is
/// recognized after two cycles, through `deadline`.
#[derive(Default)]
pub struct DutyMeter {
    level: bool,
    rise: Option<Ns>,
    edge: Ns,
    high: Ns,
    /// The last two cycle lengths. A new setting can cut one cycle short, so the longer one is
    /// used to judge the cycle in progress.
    periods: Option<[Ns; 2]>,
    duty: f32,
}

impl DutyMeter {
    pub fn duty(&self) -> f32 {
        self.duty
    }

    /// Cycle length, while the pin is toggling.
    pub fn period(&self) -> Option<Ns> {
        self.periods.map(|p| p[0].max(p[1]))
    }

    /// Hardware PWM: the duty is known.
    pub fn set(&mut self, duty: f32) -> Option<f32> {
        *self = DutyMeter {
            duty: self.duty,
            ..Default::default()
        };
        self.update(duty.clamp(0.0, 1.0))
    }

    /// Returns the duty if it changed.
    pub fn on_level(&mut self, t: Ns, level: bool) -> Option<f32> {
        if level == self.level {
            return None;
        }
        self.level = level;
        self.edge = t;
        if level {
            let cycle = self.rise.map(|r| t - r);
            self.rise = Some(t);
            match cycle {
                Some(p) if p > 0 && p <= MAX_PWM_PERIOD => {
                    let previous = self.periods.map_or(p, |last| last[0]);
                    self.periods = Some([p, previous]);
                    self.update(self.high as f32 / p as f32)
                }
                _ => {
                    self.periods = None;
                    self.update(1.0)
                }
            }
        } else {
            self.high = self.rise.map_or(0, |r| t - r);
            match self.period() {
                Some(p) => self.update((self.high as f32 / p as f32).min(1.0)),
                None => self.update(0.0),
            }
        }
    }

    /// When to call `on_deadline` if no edge comes first.
    pub fn deadline(&self) -> Option<Ns> {
        self.period().map(|p| self.edge + 2 * p)
    }

    /// The pin has stopped toggling: it's fully on or fully off.
    pub fn on_deadline(&mut self, t: Ns) -> Option<f32> {
        if self.deadline().is_none_or(|d| t < d) {
            return None;
        }
        self.periods = None;
        self.rise = None;
        self.update(if self.level { 1.0 } else { 0.0 })
    }

    fn update(&mut self, duty: f32) -> Option<f32> {
        let end = duty == 0.0 || duty == 1.0;
        if duty == self.duty || (!end && (duty - self.duty).abs() < 1e-4) {
            return None;
        }
        self.duty = duty;
        Some(duty)
    }
}

/// Small repeatable random generator, so a run gives the same result every time.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        // Spread small seeds out; the state must not be zero.
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn uniform(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Normally distributed, mean 0, standard deviation 1.
    pub fn normal(&mut self) -> f64 {
        let radius = (-2.0 * (1.0 - self.uniform()).ln()).sqrt();
        radius * (std::f64::consts::TAU * self.uniform()).cos()
    }
}
