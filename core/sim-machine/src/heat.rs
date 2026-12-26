//! Heat as a few lumped stores joined by conductances, and the fans that move it.

use crate::config::{FanConfig, FanCools, HeatConfig, HeaterConfig, Heats, Place, SensorConfig};
use sim_types::Ns;
use std::collections::VecDeque;

/// Longest integration step. The quickest store settles in about a second.
const MAX_STEP_S: f64 = 0.05;

// Places in the state vector.
const CORE: usize = 0;
const NOZZLE: usize = 1;
const PAD: usize = 2;
const PLATE: usize = 3;
const SURFACE: usize = 4;
const CHAMBER: usize = 5;
const SHELL: usize = 6;
const TOOLHEAD: usize = 7;
const ELECTRONICS: usize = 8;
/// A reading, not a store.
const NOZZLE_SENSOR: usize = 9;
const ENERGY_IN: usize = 10;
const ENERGY_TO_ROOM: usize = 11;
const ENERGY_TO_FILAMENT: usize = 12;
const N: usize = 13;

type State = [f64; N];

/// Joules since time zero.
#[derive(Clone, Copy, Debug, Default)]
pub struct Energy {
    pub supplied: f64,
    pub to_room: f64,
    pub to_filament: f64,
    pub stored: f64,
}

struct Fan {
    cfg: FanConfig,
    duty: f32,
    /// Fraction of full speed at `Heat::now`.
    speed: f32,
    broken: bool,
}

impl Fan {
    fn after(&self, dt: f32) -> f32 {
        let stalled = self.duty < self.cfg.start_duty && self.speed < 0.02;
        let goal = if stalled || self.broken { 0.0 } else { self.duty };
        goal + (self.speed - goal) * (-dt / self.cfg.spin_up_s.max(1e-3)).exp()
    }
}

/// Fan speeds, averaged over the fans that cool the same thing.
#[derive(Clone, Copy, Default)]
struct Air {
    part: f64,
    hotend: f64,
    electronics: f64,
    bed: f64,
}

pub struct Heat {
    cfg: HeatConfig,
    heaters: Vec<HeaterConfig>,
    duty: Vec<f32>,
    sensors: Vec<SensorConfig>,
    fans: Vec<Fan>,
    seed: u64,
    now: Ns,
    y: State,
    start: State,
    /// What the hotend's thermistor has felt lately, oldest first. It reads the oldest.
    felt: VecDeque<(Ns, f64)>,
    /// Plastic leaving the nozzle, and the heat it takes.
    pub flow_mm3_s: f64,
    pub filament_j_mm3_k: f64,
    /// Faults: the hotend's thermistor out of its hole, and heaters without power.
    pub sensor_loose: bool,
    pub dead: [bool; 2],
    /// Nothing warms up or cools down by itself: see `hold`.
    held: bool,
}

impl Heat {
    pub fn new(
        cfg: HeatConfig,
        heaters: Vec<HeaterConfig>,
        sensors: Vec<SensorConfig>,
        fans: Vec<FanConfig>,
        seed: u64,
    ) -> Self {
        let mut y = [cfg.room_c; N];
        for i in [CORE, NOZZLE, NOZZLE_SENSOR] {
            y[i] = cfg.hotend_start_c.unwrap_or(cfg.room_c);
        }
        y[ENERGY_IN..].fill(0.0);
        Self {
            duty: vec![0.0; heaters.len()],
            fans: fans.into_iter().map(|cfg| Fan { cfg, duty: 0.0, speed: 0.0, broken: false }).collect(),
            cfg,
            heaters,
            sensors,
            seed,
            now: 0,
            felt: VecDeque::from([(0, y[NOZZLE_SENSOR])]),
            y,
            start: y,
            flow_mm3_s: 0.0,
            filament_j_mm3_k: 0.0,
            sensor_loose: false,
            dead: [false; 2],
            held: false,
        }
    }

    /// Another hotend or other fans. Temperatures stay as they are.
    pub fn refit(&mut self, cfg: &HeatConfig, heaters: &[HeaterConfig]) {
        self.cfg = cfg.clone();
        self.heaters = heaters.to_vec();
    }

    /// Quick look: this is this hot from now on.
    pub fn hold(&mut self, heats: Heats, c: f64) {
        self.held = true;
        let parts = match heats {
            Heats::Nozzle => [CORE, NOZZLE, NOZZLE_SENSOR],
            Heats::Bed => [PAD, PLATE, SURFACE],
        };
        for i in parts {
            self.y[i] = c;
        }
        self.felt = VecDeque::from([(self.now, self.y[NOZZLE_SENSOR])]);
    }

    pub fn advance(&mut self, t: Ns) {
        if self.held && self.now < t {
            for f in &mut self.fans {
                f.speed = f.after((t - self.now) as f32 * 1e-9);
            }
            self.now = t;
        }
        while self.now < t {
            let dt_ns = (t - self.now).min((MAX_STEP_S * 1e9) as Ns);
            self.step(dt_ns as f64 * 1e-9);
            self.now += dt_ns;
            self.felt.push_back((self.now, self.y[NOZZLE_SENSOR]));
            let then = self.now.saturating_sub((self.cfg.nozzle_sensor_delay_s * 1e9) as Ns);
            while self.felt.get(1).is_some_and(|(t, _)| *t <= then) {
                self.felt.pop_front();
            }
        }
    }

    pub fn set_heater(&mut self, t: Ns, id: usize, duty: f32) {
        self.advance(t);
        if let Some(d) = self.duty.get_mut(id) {
            *d = duty.clamp(0.0, 1.0);
        }
    }

    pub fn set_fan(&mut self, t: Ns, id: usize, duty: f32) {
        self.advance(t);
        if let Some(f) = self.fans.get_mut(id) {
            f.duty = duty.clamp(0.0, 1.0);
        }
    }

    pub fn fan_speed(&self, id: usize) -> f32 {
        self.fans.get(id).map_or(0.0, |f| f.speed)
    }

    pub fn fan_rps(&self, id: usize) -> f32 {
        self.fans.get(id).map_or(0.0, |f| f.speed * f.cfg.max_rps)
    }

    /// Speed of the fan that cools the print, 0 to 1.
    pub fn part_fan(&self) -> f64 {
        self.air().part
    }

    pub fn break_fans(&mut self, what: FanCools, broken: bool) {
        for f in self.fans.iter_mut().filter(|f| f.cfg.cools == what) {
            f.broken = broken;
        }
    }

    pub fn duty(&self, id: usize) -> f32 {
        self.duty.get(id).copied().unwrap_or(0.0)
    }

    pub fn nozzle_c(&self) -> f64 {
        self.y[NOZZLE]
    }

    /// True temperature, without the sensor's noise.
    pub fn at(&self, place: Place) -> f64 {
        match place {
            Place::Nozzle => self.felt[0].1,
            Place::Bed => self.y[PAD],
            Place::BedSurface => self.y[SURFACE],
            Place::Chamber => self.y[CHAMBER],
            Place::Toolhead => self.y[TOOLHEAD],
            Place::Electronics => self.y[ELECTRONICS],
            Place::Room => self.cfg.room_c,
        }
    }

    /// What a sensor reads. The noise depends only on the time, so asking twice agrees.
    pub fn sensor(&self, t: Ns, id: usize) -> f32 {
        let Some(s) = self.sensors.get(id) else {
            return self.cfg.room_c as f32;
        };
        let mut c = self.at(s.at) + s.offset_c;
        if s.noise_c > 0.0 {
            c += s.noise_c * gaussian(self.seed ^ ((id as u64 + 1) << 56) ^ t);
        }
        c as f32
    }

    pub fn energy(&self) -> Energy {
        let c = &self.cfg;
        let stores = [
            (CORE, c.core_j_k),
            (NOZZLE, c.nozzle_j_k),
            (PAD, c.pad_j_k),
            (PLATE, c.plate_j_k),
            (SURFACE, c.surface_j_k),
            (CHAMBER, c.chamber_j_k),
            (SHELL, c.shell_j_k),
            (TOOLHEAD, c.toolhead_j_k),
            (ELECTRONICS, c.electronics_j_k),
        ];
        Energy {
            supplied: self.y[ENERGY_IN],
            to_room: self.y[ENERGY_TO_ROOM],
            to_filament: self.y[ENERGY_TO_FILAMENT],
            stored: stores.iter().map(|(i, jk)| jk * (self.y[*i] - self.start[*i])).sum(),
        }
    }

    fn air(&self) -> Air {
        let mean = |what: FanCools| {
            let (mut sum, mut n) = (0.0, 0);
            for f in self.fans.iter().filter(|f| f.cfg.cools == what) {
                sum += f.speed as f64;
                n += 1;
            }
            if n == 0 { 0.0 } else { sum / n as f64 }
        };
        Air {
            part: mean(FanCools::Part),
            hotend: mean(FanCools::Hotend),
            electronics: mean(FanCools::Electronics),
            bed: mean(FanCools::Bed),
        }
    }

    fn step(&mut self, dt: f64) {
        let mut watts = [0.0; 2];
        for (h, d) in self.heaters.iter().zip(&self.duty) {
            let i = (h.heats == Heats::Bed) as usize;
            watts[i] += if self.dead[i] { 0.0 } else { h.power_w * *d as f64 };
        }
        let air = self.air();
        let f = |y: &State| self.slope(y, watts, air);
        let add = |y: &State, k: &State, h: f64| std::array::from_fn(|i| y[i] + h * k[i]);
        let k1 = f(&self.y);
        let k2 = f(&add(&self.y, &k1, dt / 2.0));
        let k3 = f(&add(&self.y, &k2, dt / 2.0));
        let k4 = f(&add(&self.y, &k3, dt));
        for i in 0..N {
            self.y[i] += dt / 6.0 * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
        }
        for f in &mut self.fans {
            f.speed = f.after(dt as f32);
        }
    }

    fn slope(&self, y: &State, watts: [f64; 2], air: Air) -> State {
        let c = &self.cfg;
        let hot = |watts: f64, ptc: f64, c: f64| watts / (1.0 + ptc * (c - 25.0)).max(0.1);
        let core_watts = hot(watts[0], c.core_ptc_per_k, y[CORE]);
        let pad_watts = hot(watts[1], c.pad_ptc_per_k, y[PAD]);
        let core_nozzle = c.core_to_nozzle_w_k * (y[CORE] - y[NOZZLE]);
        let nozzle_w_k = c.nozzle_loss_w_k + c.nozzle_fan_loss_w_k * air.part;
        let to_toolhead = c.nozzle_to_toolhead * nozzle_w_k * (y[NOZZLE] - y[TOOLHEAD]);
        let near = y[CHAMBER] + c.nozzle_air_bed_share * (y[PAD] - y[CHAMBER]);
        let to_air = (1.0 - c.nozzle_to_toolhead) * nozzle_w_k * (y[NOZZLE] - near);
        let to_filament =
            self.flow_mm3_s * self.filament_j_mm3_k * (y[NOZZLE] - y[CHAMBER]);

        let pad_plate = c.pad_to_plate_w_k * (y[PAD] - y[PLATE]);
        let plate_surface = c.plate_to_surface_w_k * (y[PLATE] - y[SURFACE]);
        let fan = c.bed_fan_loss_w_k * air.bed;
        let under = (c.underside_loss_w_k + fan / 2.0) * (y[PLATE] - y[CHAMBER]);
        let over = (c.surface_loss_w_k + fan / 2.0) * (y[SURFACE] - y[CHAMBER]);

        let toolhead_w_k = c.toolhead_loss_w_k + c.toolhead_fan_loss_w_k * air.hotend;
        let toolhead_air = toolhead_w_k * (y[TOOLHEAD] - y[CHAMBER]);
        let chamber_room = c.chamber_loss_w_k * (y[CHAMBER] - c.room_c);
        let chamber_shell = c.chamber_to_shell_w_k * (y[CHAMBER] - y[SHELL]);
        let shell_room = c.shell_loss_w_k * (y[SHELL] - c.room_c);
        let electronics_w_k =
            c.electronics_loss_w_k + c.electronics_fan_loss_w_k * air.electronics;
        let electronics_room = electronics_w_k * (y[ELECTRONICS] - c.room_c);

        let to_chamber = to_air + under + over + toolhead_air;
        let mut d = [0.0; N];
        d[CORE] = (core_watts - core_nozzle) / c.core_j_k;
        d[NOZZLE] = (core_nozzle - to_toolhead - to_air - to_filament) / c.nozzle_j_k;
        d[PAD] = (pad_watts - pad_plate) / c.pad_j_k;
        d[PLATE] = (pad_plate - plate_surface - under) / c.plate_j_k;
        d[SURFACE] = (plate_surface - over) / c.surface_j_k;
        d[CHAMBER] = (to_chamber - chamber_room - chamber_shell) / c.chamber_j_k;
        d[SHELL] = (chamber_shell - shell_room) / c.shell_j_k;
        d[TOOLHEAD] = (to_toolhead + c.toolhead_w - toolhead_air) / c.toolhead_j_k;
        d[ELECTRONICS] = (c.electronics_w - electronics_room) / c.electronics_j_k;
        let felt = if self.sensor_loose {
            // Hanging beside the block: mostly air.
            y[CHAMBER] + 0.2 * (y[NOZZLE] - y[CHAMBER])
        } else {
            y[NOZZLE]
        };
        let lag = if self.sensor_loose { 10.0 } else { c.nozzle_sensor_s };
        d[NOZZLE_SENSOR] = (felt - y[NOZZLE_SENSOR]) / lag;
        d[ENERGY_IN] = core_watts + pad_watts + c.toolhead_w + c.electronics_w;
        d[ENERGY_TO_ROOM] = chamber_room + shell_room + electronics_room;
        d[ENERGY_TO_FILAMENT] = to_filament;
        d
    }
}

fn mix(key: u64) -> u64 {
    let mut z = key.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// The top 53 bits as a number between 0 and 1.
fn share(v: u64) -> f64 {
    ((v >> 11) as f64 + 0.5) / (1u64 << 53) as f64
}

/// Evenly distributed number between 0 and 1, fixed by its key.
pub fn unit(key: u64) -> f64 {
    share(mix(key))
}

/// Normally distributed number, mean 0 and deviation 1, fixed by its key.
pub fn gaussian(key: u64) -> f64 {
    let a = mix(key);
    (-2.0 * share(a).ln()).sqrt() * (std::f64::consts::TAU * share(mix(a))).cos()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_is_repeatable_and_the_right_size() {
        assert_eq!(gaussian(42), gaussian(42));
        let n = 100_000;
        let v: Vec<f64> = (0..n).map(|i| gaussian(i * 1_000_000)).collect();
        let mean = v.iter().sum::<f64>() / n as f64;
        let var = v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n as f64;
        assert!(mean.abs() < 0.02, "{mean}");
        assert!((var - 1.0).abs() < 0.02, "{var}");
    }
}
