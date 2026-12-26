//! Motor steps to positions. Everything here is worked out from whole step counts each time it's
//! asked for, so the same counts always give exactly the same position.

use crate::bed::Bed;
use crate::config::{Drives, Frame, Gantry, MotorConfig, Resonance, Tap};
use sim_types::Ns;

/// Rotor positions are counted in 1/256 of a full step, the finest setting a TMC2209 has.
pub const UNITS_PER_FULL_STEP: i64 = 256;
/// Recent steps each motor remembers, to answer for a moment just before its latest step.
const HISTORY: usize = 32;

pub struct Motor {
    pub cfg: MotorConfig,
    units: i64,
    /// When each recent step happened, and the position before it.
    history: [(Ns, i64); HISTORY],
    next: usize,
    pub enabled: bool,
    pub amps: f32,
    pub start_mm: f64,
    mm_per_unit: f64,
    pub lost_steps: i64,
    /// When it started getting steps with its driver off.
    pub ignoring_since: Option<Ns>,
    pub ignoring_told: bool,
    pub no_slip_before: Ns,
}

impl Motor {
    pub fn new(cfg: MotorConfig) -> Self {
        Self {
            mm_per_unit: Self::mm_per_unit(&cfg),
            cfg,
            units: 0,
            history: [(0, 0); HISTORY],
            next: 0,
            enabled: false,
            amps: 0.0,
            start_mm: 0.0,
            lost_steps: 0,
            ignoring_since: None,
            ignoring_told: false,
            no_slip_before: 0,
        }
    }

    fn mm_per_unit(cfg: &MotorConfig) -> f64 {
        let units_per_turn = cfg.full_steps as f64 * UNITS_PER_FULL_STEP as f64;
        cfg.rotation_distance / cfg.gear_ratio / units_per_turn
    }

    /// Other gears. What the motor has moved so far stays moved.
    pub fn regear(&mut self, rotation_distance: f64, gear_ratio: f64) {
        let mm = self.mm();
        (self.cfg.rotation_distance, self.cfg.gear_ratio) = (rotation_distance, gear_ratio);
        self.mm_per_unit = Self::mm_per_unit(&self.cfg);
        self.start_mm = mm - self.units as f64 * self.mm_per_unit;
    }

    #[inline]
    pub fn step(&mut self, t: Ns, forward: bool, microsteps: u16) {
        let size = UNITS_PER_FULL_STEP / microsteps.clamp(1, 256) as i64;
        self.history[self.next] = (t, self.units);
        self.next = (self.next + 1) % HISTORY;
        self.units += if forward == self.cfg.positive_dir_high { size } else { -size };
    }

    #[inline]
    pub fn units_at(&self, t: Ns) -> i64 {
        let mut units = self.units;
        for back in 1..=HISTORY {
            let (when, before) = self.history[(self.next + HISTORY - back) % HISTORY];
            if when <= t {
                break;
            }
            units = before;
        }
        units
    }

    /// Belt, gantry corner or filament position at `t`, from the steps up to then.
    #[inline]
    pub fn mm_at(&self, t: Ns) -> f64 {
        self.start_mm + self.units_at(t) as f64 * self.mm_per_unit
    }

    #[inline]
    pub fn mm(&self) -> f64 {
        self.start_mm + self.units as f64 * self.mm_per_unit
    }

    /// Rotor angle since time zero. Positive moves the axis in its positive direction.
    pub fn radians_at(&self, t: Ns) -> f64 {
        let turn = self.cfg.full_steps as f64 * UNITS_PER_FULL_STEP as f64;
        self.units_at(t) as f64 / turn * std::f64::consts::TAU
    }

    pub fn mm_per_turn(&self) -> f64 {
        self.cfg.rotation_distance / self.cfg.gear_ratio
    }

    /// Someone moves the belt, and the rotor with it.
    pub fn drag(&mut self, mm: f64) {
        let d = (mm / self.mm_per_unit).round() as i64;
        self.units += d;
        for h in &mut self.history {
            h.1 += d;
        }
    }

    /// The rotor falls back by one electrical cycle, four full steps.
    pub fn slip(&mut self, forward: bool) {
        let d = if forward { -4 } else { 4 } * UNITS_PER_FULL_STEP;
        self.units += d;
        for h in &mut self.history {
            h.1 += d;
        }
        self.lost_steps += 4;
    }
}

/// Which motor drives what.
pub struct Drive {
    pub a: usize,
    pub b: usize,
    pub z: [usize; 4],
    pub extruder: Option<usize>,
}

impl Drive {
    /// `MachineConfig::check` has made sure they're all there.
    pub fn new(motors: &[MotorConfig]) -> Self {
        let find = |d: Drives| motors.iter().position(|m| m.drives == d);
        let need = |d: Drives| find(d).expect("checked: every axis has a motor");
        Self {
            a: need(Drives::A),
            b: need(Drives::B),
            z: [need(Drives::Z0), need(Drives::Z1), need(Drives::Z2), need(Drives::Z3)],
            extruder: find(Drives::Extruder),
        }
    }
}

/// CoreXY: motor A moves X + Y, motor B moves X - Y.
#[inline]
pub fn corexy(a: f64, b: f64) -> [f64; 2] {
    [0.5 * (a + b), 0.5 * (a - b)]
}

/// Corner heights the gantry really takes. Four belts can ask for a twist; the gantry follows
/// part of it and the belts stretch for the rest.
pub fn settle_corners(h: [f64; 4], twist_follow: f64) -> [f64; 4] {
    let resisted = (1.0 - twist_follow) * 0.25 * (h[0] - h[1] + h[2] - h[3]);
    [h[0] - resisted, h[1] + resisted, h[2] - resisted, h[3] + resisted]
}

/// Nozzle height with Tap seated. The X beam hangs between points on the two Y rails, so the
/// height is linear along each.
#[inline]
pub fn gantry_height(g: &Gantry, h: [f64; 4], x: f64, y: f64) -> f64 {
    let [lo, hi] = g.corners;
    let u = (x - lo[0]) / (hi[0] - lo[0]);
    let v = (y - lo[1]) / (hi[1] - lo[1]);
    let left = h[0] + (h[1] - h[0]) * v;
    let right = h[3] + (h[2] - h[3]) * v;
    left + (right - left) * u
}

/// Where the nozzle and the Tap carriage are.
#[derive(Clone, Copy, Debug, Default)]
pub struct Nozzle {
    pub z: f64,
    /// How far the nozzle has pushed the Tap carriage up.
    pub lift: f64,
    /// How far past the end of Tap's travel the gantry has been driven.
    pub crush: f64,
}

pub fn nozzle(free_z: f64, x: f64, y: f64, bed: &Bed, tap: &Tap, frame: &Frame) -> Nozzle {
    let free_z = free_z.min(frame.z_top);
    let push = bed.height(x, y).map_or(0.0, |b| (b - free_z).max(0.0));
    let lift = push.min(tap.max_lift_mm);
    Nozzle { z: free_z + lift, lift, crush: push - lift }
}

/// Toolhead on a springy belt, for one axis.
pub struct Spring {
    /// Real position and speed, in mm and mm/s.
    pub x: f64,
    pub v: f64,
    pub a: f64,
    belt: f64,
    belt_v: f64,
    w2: f64,
    damp: f64,
    tight: (f64, f64),
    smooth: f64,
    pub mass_kg: f64,
}

/// The motor's speed is smoothed over this, so single microsteps don't rattle the damping.
const BELT_SPEED_TAU_S: f64 = 0.001;
/// A loose belt's resonance, as a fraction of a tight one's.
const LOOSE_BELT: f64 = 0.6;

impl Spring {
    pub fn new(cfg: &Resonance, axis: usize, start: f64, dt: f64) -> Self {
        let mass_kg = cfg.mass_kg[axis] + cfg.extra_mass_kg;
        let w = std::f64::consts::TAU * cfg.hz[axis] * (cfg.mass_kg[axis] / mass_kg).sqrt();
        let tight = (w * w, 2.0 * cfg.damping[axis] * w);
        Self {
            x: start,
            v: 0.0,
            a: 0.0,
            belt: start,
            belt_v: 0.0,
            w2: tight.0,
            damp: tight.1,
            tight,
            smooth: 1.0 - (-dt / BELT_SPEED_TAU_S).exp(),
            mass_kg,
        }
    }

    #[inline]
    pub fn tick(&mut self, belt: f64, dt: f64) {
        self.belt_v += ((belt - self.belt) / dt - self.belt_v) * self.smooth;
        self.belt = belt;
        // Position first: done the other way round, it runs a tick ahead of the belt.
        self.x += self.v * dt;
        self.a = self.w2 * (belt - self.x) + self.damp * (self.belt_v - self.v);
        self.v += self.a * dt;
    }

    /// A loose belt is softer, so it rings more slowly and further.
    pub fn set_loose(&mut self, loose: bool) {
        let f = if loose { LOOSE_BELT } else { 1.0 };
        self.w2 = self.tight.0 * f * f;
        self.damp = self.tight.1 * f;
    }

    pub fn is_still(&self) -> bool {
        self.v.abs() < 1e-3 && self.belt_v.abs() < 1e-3 && (self.belt - self.x).abs() < 1e-5
    }

    pub fn rest(&mut self) {
        self.rest_at(self.belt);
    }

    pub fn rest_at(&mut self, belt: f64) {
        self.belt = belt;
        self.x = belt;
        (self.v, self.a, self.belt_v) = (0.0, 0.0, 0.0);
    }

    /// Position `ahead` seconds after the latest tick.
    fn position(&self, ahead: f64) -> f64 {
        self.x + self.v * ahead
    }

    /// Acceleration in mm/s^2, with the belt at `belt`, `ahead` seconds after the latest tick.
    pub fn accel(&self, belt: f64, ahead: f64) -> f64 {
        let v = self.v + self.a * ahead;
        self.w2 * (belt - self.position(ahead)) + self.damp * (self.belt_v - v)
    }

    pub fn stiffness_n_mm(&self) -> f64 {
        self.mass_kg * self.w2 * 1e-3
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn motor(positive_dir_high: bool) -> Motor {
        Motor::new(MotorConfig {
            name: "m".into(),
            drives: Drives::A,
            positive_dir_high,
            rotation_distance: 40.0,
            gear_ratio: 5.0,
            full_steps: 200,
        })
    }

    #[test]
    fn a_turn_of_steps_is_a_turn_of_belt() {
        for (high, microsteps) in [(true, 16), (false, 16), (true, 32), (true, 256)] {
            let mut m = motor(high);
            for i in 0..200 * microsteps as u64 {
                m.step(i, high, microsteps);
            }
            assert_eq!(m.mm(), 8.0);
            assert!((m.radians_at(u64::MAX) - std::f64::consts::TAU).abs() < 1e-12);
            m.step(1_000_000, !high, 1);
            assert_eq!(m.mm(), 8.0 - 8.0 / 200.0);
        }
    }

    #[test]
    fn other_gears_keep_what_was_fed_and_feed_their_own_way_from_then_on() {
        let mut m = motor(true);
        let turn = |m: &mut Motor| (0..200).for_each(|i| m.step(i, true, 1));
        turn(&mut m);
        let fed = m.mm();
        m.regear(4.69, 1.0);
        assert!((m.mm() - fed).abs() < 1e-12);
        let units = m.units;
        turn(&mut m);
        let turns = (m.units - units) as f64 / (200 * UNITS_PER_FULL_STEP) as f64;
        assert!(turns > 0.0 && (m.mm() - fed - 4.69 * turns).abs() < 1e-12);
    }

    #[test]
    fn position_is_exact_at_a_moment_before_the_latest_steps() {
        let mut m = motor(true);
        for i in 1..=100 {
            m.step(i * 1000, true, 16);
        }
        assert_eq!(m.units_at(100_000), 1600);
        assert_eq!(m.units_at(99_999), 1584);
        assert_eq!(m.units_at(90_500), 1440);
    }

    #[test]
    fn a_twist_is_shared_and_a_tilt_is_not() {
        let tilt = [1.0, 2.0, 5.0, 4.0];
        assert_eq!(settle_corners(tilt, 0.0), tilt);
        let twisted = [1.0, 0.0, 1.0, 0.0];
        assert_eq!(settle_corners(twisted, 0.0), [0.5; 4]);
        assert_eq!(settle_corners(twisted, 1.0), twisted);
    }
}
