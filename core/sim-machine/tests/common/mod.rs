//! A stand-in for Klipper: turns moves into steps, homes, probes, levels and controls heaters
//! the way Klipper does, against the public `World` interface.
#![allow(dead_code)]

pub mod prints;

use sim_machine::{Machine, MachineConfig};
use sim_types::{Id, Ns, World};

pub const X: usize = 0;
pub const Y: usize = 1;
pub const Z: usize = 2;
pub const E: usize = 6;
/// The usual microsteps, and the motor positions they give: A, B, four Z, extruder.
pub const MICROSTEPS: [u16; 7] = [32, 32, 16, 16, 16, 16, 16];
const STEPS_PER_MM: [f64; 7] = [
    160.0,
    160.0,
    400.0,
    400.0,
    400.0,
    400.0,
    200.0 * 16.0 * 9.0 / 46.9,
];
/// `!` in the config's dir pins.
const DIR_INVERTED: [bool; 7] = [true, true, true, false, true, false, false];

pub struct Rig {
    pub m: Machine,
    pub t: Ns,
    /// Steps sent to each motor, and where Klipper thinks step zero is.
    pub sent: [i64; 7],
    pub zero: [f64; 7],
    pub steps: u64,
    /// Real time the machine took to take the steps, without the work of making them.
    pub spent: std::time::Duration,
}

impl Rig {
    pub fn new(cfg: MachineConfig) -> Self {
        let mut m = Machine::new(cfg).unwrap();
        for i in 0..7 {
            m.motor_power(0, i, true, if i == 6 { 0.6 } else { 0.9 });
        }
        Self { m, t: 1_000_000, sent: [0; 7], zero: [0.0; 7], steps: 0, spent: Default::default() }
    }

    /// The example machine, changed by `f`.
    pub fn example(f: impl FnOnce(&mut MachineConfig)) -> Self {
        let mut cfg = MachineConfig::example();
        f(&mut cfg);
        Self::new(cfg)
    }

    /// The same with a flat bed and level gantry at a known place, as if just homed there.
    pub fn homed(at: [f64; 3], f: impl FnOnce(&mut MachineConfig)) -> Self {
        let mut r = Self::example(|cfg| {
            cfg.bed.mesh = None;
            cfg.gantry.start_xy = [at[0], at[1]];
            cfg.gantry.start_heights = [at[2]; 4];
            f(cfg);
        });
        r.set_position(at);
        r
    }

    pub fn step(&mut self, motor: usize, up: bool) {
        self.m.step(self.t, motor as Id, up != DIR_INVERTED[motor], MICROSTEPS[motor]);
        self.sent[motor] += if up { 1 } else { -1 };
        self.steps += 1;
    }

    /// Klipper's belief about each motor's belt, in mm.
    pub fn motor_mm(&self, i: usize) -> f64 {
        self.zero[i] + self.sent[i] as f64 / STEPS_PER_MM[i]
    }

    pub fn position(&self) -> [f64; 3] {
        let (a, b) = (self.motor_mm(0), self.motor_mm(1));
        [0.5 * (a + b), 0.5 * (a - b), self.motor_mm(Z)]
    }

    /// Klipper's G92-like `set_position` after homing.
    pub fn set_position(&mut self, [x, y, z]: [f64; 3]) {
        let want = [x + y, x - y, z, z, z, z];
        for (i, w) in want.into_iter().enumerate() {
            self.zero[i] = w - self.sent[i] as f64 / STEPS_PER_MM[i];
        }
    }

    /// Runs every motor along a path given in motor mm as a function of seconds. `stop` is asked
    /// after every step, and ends the run.
    pub fn follow(
        &mut self,
        seconds: f64,
        path: impl Fn(f64) -> [f64; 7],
        mut stop: impl FnMut(&mut Rig) -> bool,
    ) -> bool {
        const DT: f64 = 50e-6;
        let t0 = self.t;
        let steps = |p: [f64; 7], zero: &[f64; 7]| -> [f64; 7] {
            std::array::from_fn(|i| (p[i] - zero[i]) * STEPS_PER_MM[i])
        };
        let mut from = steps(path(0.0), &self.zero);
        let mut due: Vec<(f64, usize, bool)> = Vec::new();
        for k in 1..=(seconds / DT).ceil() as usize {
            let to = steps(path((k as f64 * DT).min(seconds)), &self.zero);
            due.clear();
            for i in 0..7 {
                let mut at = self.sent[i];
                // A step is due when the path is half a step past the last one.
                while to[i] - at as f64 > 0.5 + 1e-9 || to[i] - at as f64 <= -0.5 - 1e-9 {
                    let up = to[i] > at as f64;
                    let edge = at as f64 + if up { 0.5 } else { -0.5 };
                    let f = ((edge - from[i]) / (to[i] - from[i])).clamp(0.0, 1.0);
                    due.push((((k - 1) as f64 + f) * DT, i, up));
                    at += if up { 1 } else { -1 };
                }
            }
            due.sort_by(|a, b| a.0.total_cmp(&b.0));
            let clock = std::time::Instant::now();
            for (s, i, up) in &due {
                self.t = (t0 + (s * 1e9) as Ns).max(self.t);
                self.step(*i, *up);
                if stop(self) {
                    return true;
                }
            }
            self.spent += clock.elapsed();
            from = to;
        }
        self.t = self.t.max(t0 + (seconds * 1e9) as Ns);
        false
    }

    /// One straight move with constant acceleration. Extruder untouched.
    pub fn go(&mut self, to: [f64; 3], speed: f64, accel: f64) {
        self.go_until(to, speed, accel, |_| false);
    }

    pub fn go_until(
        &mut self,
        to: [f64; 3],
        speed: f64,
        accel: f64,
        stop: impl FnMut(&mut Rig) -> bool,
    ) -> bool {
        let from = self.position();
        let e = self.motor_mm(E);
        let mut plan = Plan::new(from, e);
        plan.accel = accel;
        plan.line(to, 0.0, speed);
        if plan.moves.is_empty() {
            return false;
        }
        let path = plan.path(0.0, None);
        self.follow(path.seconds(), |t| path.motors(t), stop)
    }

    /// Homes one of X and Y against its endstop, as the config would.
    pub fn home(&mut self, axis: usize, switch: &str, at: f64) {
        let id = self.m.switch_id(switch).unwrap();
        for back in [0.0, 5.0] {
            let mut p = self.position();
            p[axis] -= back;
            self.go(p, 100.0, 3000.0);
            p[axis] += 1.5 * 340.0;
            assert!(self.go_until(p, 100.0, 3000.0, |r| r.m.switch(r.t, id)), "no endstop");
            let mut now = self.position();
            now[axis] = at;
            self.set_position(now);
        }
    }

    /// One Tap probe downward from here. Returns Klipper's Z where it triggered.
    pub fn probe(&mut self) -> f64 {
        let tap = self.m.switch_id("tap").unwrap();
        let mut p = self.position();
        let up = p[2];
        p[2] -= 45.0;
        assert!(self.go_until(p, 10.0, 350.0, |r| r.m.switch(r.t, tap)), "Tap never triggered");
        let z = self.position()[2];
        p[2] = up;
        self.go(p, 10.0, 350.0);
        z
    }

    pub fn wait(&mut self, seconds: f64) {
        self.t += (seconds * 1e9) as Ns;
        self.m.snapshot(self.t);
    }
}

/// Klipper's planner: corner speeds, acceleration, pressure advance and input shaping.
pub struct Plan {
    at: [f64; 4],
    pub accel: f64,
    pub corner: f64,
    moves: Vec<Move>,
}

struct Move {
    from: [f64; 4],
    dir: [f64; 4],
    len: f64,
    speed: f64,
    accel: f64,
    corner: f64,
    prints: bool,
    travels: bool,
}

#[derive(Clone, Copy)]
struct Leg {
    t0: f64,
    ramp_up: f64,
    cruise: f64,
    ramp_down: f64,
    v0: f64,
    v: f64,
    accel: f64,
    from: [f64; 4],
    dir: [f64; 4],
    prints: bool,
}

pub struct Path {
    legs: Vec<Leg>,
    advance: f64,
    shaper: Option<[f64; 2]>,
    end: f64,
}

impl Plan {
    pub fn new(at: [f64; 3], e: f64) -> Self {
        Self { at: [at[0], at[1], at[2], e], accel: 3000.0, corner: 5.0, moves: Vec::new() }
    }

    pub fn len(&self) -> usize {
        self.moves.len()
    }

    pub fn position(&self) -> [f64; 3] {
        [self.at[0], self.at[1], self.at[2]]
    }

    /// G1 with relative extrusion.
    pub fn line(&mut self, to: [f64; 3], e: f64, speed: f64) {
        let d = [to[0] - self.at[0], to[1] - self.at[1], to[2] - self.at[2], e];
        let mut len = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
        let travels = len > 1e-9;
        if !travels {
            len = e.abs();
        }
        if len < 1e-9 {
            return;
        }
        self.moves.push(Move {
            from: self.at,
            dir: d.map(|v| v / len),
            len,
            speed,
            accel: self.accel,
            corner: self.corner,
            prints: travels && e > 0.0,
            travels,
        });
        self.at = [to[0], to[1], to[2], self.at[3] + e];
    }

    /// G1 to a point on the same layer, extruding a line of this size.
    pub fn print(&mut self, x: f64, y: f64, width: f64, height: f64, speed: f64) {
        let len = (x - self.at[0]).hypot(y - self.at[1]);
        let e = len * sim_machine::section_mm2(width, height) / FILAMENT_MM2;
        self.line([x, y, self.at[2]], e, speed);
    }

    pub fn extrude(&mut self, e: f64, speed: f64) {
        self.line([self.at[0], self.at[1], self.at[2]], e, speed);
    }

    fn corner_speed2(&self, a: &Move, b: &Move) -> f64 {
        if !a.travels || !b.travels {
            return 0.0;
        }
        let cos = -(0..3).map(|i| a.dir[i] * b.dir[i]).sum::<f64>();
        if cos > 0.999999 {
            return 0.0;
        }
        let mut v2 = a.speed.min(b.speed).powi(2);
        let de = (a.dir[3] - b.dir[3]).abs();
        if de > 1e-12 {
            v2 = v2.min((1.0 / de).powi(2));
        }
        if cos > -0.999999 {
            let sin_half = (0.5 * (1.0 - cos)).sqrt();
            let deviation = b.corner.powi(2) * (2f64.sqrt() - 1.0) / b.accel;
            let r = deviation * sin_half / (1.0 - sin_half);
            let tan_half = sin_half / (0.5 * (1.0 + cos)).sqrt();
            let limit = 0.5 * tan_half * b.accel;
            v2 = v2.min(r * b.accel).min(limit * a.len).min(limit * b.len);
        }
        v2
    }

    pub fn path(self, advance: f64, shaper: Option<[f64; 2]>) -> Path {
        let n = self.moves.len();
        // Highest speed squared at the start of each move, then at the end of the last.
        let mut v2 = vec![0.0; n + 1];
        for i in 1..n {
            v2[i] = self.corner_speed2(&self.moves[i - 1], &self.moves[i]);
        }
        for i in (0..n).rev() {
            v2[i] = f64::min(v2[i], v2[i + 1] + 2.0 * self.moves[i].accel * self.moves[i].len);
        }
        for i in 0..n {
            v2[i + 1] = f64::min(v2[i + 1], v2[i] + 2.0 * self.moves[i].accel * self.moves[i].len);
        }
        let mut t0 = 0.0;
        let mut legs = Vec::new();
        for (i, m) in self.moves.iter().enumerate() {
            let a = m.accel;
            let peak2 = (0.5 * (v2[i] + v2[i + 1]) + a * m.len).min(m.speed * m.speed);
            let (v0, v1, v) = (v2[i].sqrt(), v2[i + 1].sqrt(), peak2.sqrt());
            let (ramp_up, ramp_down) = ((v - v0) / a, (v - v1) / a);
            let ramps = (2.0 * peak2 - v2[i] - v2[i + 1]) / (2.0 * a);
            let cruise = ((m.len - ramps) / v).max(0.0);
            legs.push(Leg {
                t0,
                ramp_up,
                cruise,
                ramp_down,
                v0,
                v,
                accel: a,
                from: m.from,
                dir: m.dir,
                prints: m.prints,
            });
            t0 += ramp_up + cruise + ramp_down;
        }
        Path { legs, advance, shaper, end: t0 }
    }
}

const SMOOTH_S: f64 = 0.040;

impl Path {
    pub fn seconds(&self) -> f64 {
        self.end + if self.shaper.is_some() || self.advance > 0.0 { 0.05 } else { 0.0 }
    }

    /// Number of the move being made: which `Plan::line` that did something it was.
    pub fn move_at(&self, t: f64) -> usize {
        self.legs.partition_point(|l| l.t0 <= t - 0.025).max(1) - 1
    }

    /// Unshaped position, and extruder position with pressure advance.
    fn plain(&self, t: f64) -> [f64; 4] {
        let t = t.clamp(0.0, self.end);
        let l = &self.legs[self.legs.partition_point(|l| l.t0 <= t).max(1) - 1];
        let mut s = t - l.t0;
        let (mut d, mut v) = (0.0, l.v0);
        let part = s.min(l.ramp_up);
        d += v * part + 0.5 * l.accel * part * part;
        v += l.accel * part;
        s -= part;
        let part = s.min(l.cruise);
        d += l.v * part;
        s -= part;
        if s > 0.0 {
            let part = s.min(l.ramp_down);
            d += l.v * part - 0.5 * l.accel * part * part;
            v = l.v - l.accel * part;
        }
        let mut p: [f64; 4] = std::array::from_fn(|i| l.from[i] + l.dir[i] * d);
        if l.prints {
            p[3] += self.advance * l.dir[3] * v;
        }
        p
    }

    pub fn motors(&self, t: f64) -> [f64; 7] {
        // Shaping and smoothing look ahead, so run everything a little late.
        let t = if self.seconds() > self.end { t - 0.025 } else { t };
        let mut p = self.plain(t);
        if let Some(hz) = self.shaper {
            for i in 0..2 {
                // Klipper's ZV shaper with its default damping ratio of 0.1.
                let df = (1.0f64 - 0.01).sqrt();
                let k = (-0.1 * std::f64::consts::PI / df).exp();
                let half = 0.5 / (hz[i] * df);
                let mid = half * k / (1.0 + k);
                p[i] = (self.plain(t + mid)[i] + k * self.plain(t + mid - half)[i]) / (1.0 + k);
            }
        }
        if self.advance > 0.0 {
            const N: i32 = 8;
            let (mut sum, mut weight) = (0.0, 0.0);
            for k in -N..=N {
                let w = (N + 1 - k.abs()) as f64;
                let at = t + k as f64 / (N + 1) as f64 * SMOOTH_S / 2.0;
                sum += w * self.plain(at)[3];
                weight += w;
            }
            p[3] = sum / weight;
        }
        let z = p[2];
        [p[0] + p[1], p[0] - p[1], z, z, z, z, p[3]]
    }
}

pub const FILAMENT_MM2: f64 = std::f64::consts::FRAC_PI_4 * 1.75 * 1.75;

/// Klipper's heater loop: a reading every 0.3 s, PID, and output that lags by one reading.
pub struct KlipperHeater {
    pub sensor: Id,
    pub heater: Id,
    pub kp: f64,
    pub ki: f64,
    pub kd: f64,
    pub max_power: f64,
    pub target: f64,
    prev_temp: f64,
    prev_slope: f64,
    prev_integral: f64,
    last_pwm: f64,
    next_pwm_time: f64,
    pub smoothed: f64,
    pub check: VerifyHeater,
}

pub const REPORT_S: f64 = 0.300;

impl KlipperHeater {
    pub fn new(m: &Machine, name: &str, pid: [f64; 3], max_power: f64) -> Self {
        let gain_time = if name == "heater_bed" { 60.0 } else { 20.0 };
        Self {
            sensor: m.sensor_id(name).unwrap(),
            heater: m.heater_id(name).unwrap(),
            kp: pid[0] / 255.0,
            ki: pid[1] / 255.0,
            kd: pid[2] / 255.0,
            max_power,
            target: 0.0,
            prev_temp: 0.0,
            prev_slope: 0.0,
            prev_integral: 0.0,
            last_pwm: 0.0,
            next_pwm_time: 0.0,
            smoothed: 0.0,
            check: VerifyHeater::new(gain_time),
        }
    }

    pub fn nozzle(m: &Machine) -> Self {
        Self::new(m, "extruder", [26.0, 5.2, 32.5], 1.0)
    }

    pub fn bed(m: &Machine) -> Self {
        Self::new(m, "heater_bed", [50.0, 2.2, 284.0], 0.9)
    }

    /// Average of eight quick samples, as the firmware takes them.
    pub fn read(&self, m: &mut Machine, t: Ns) -> f64 {
        let sum: f64 =
            (0..8).map(|i| m.temperature(t + i * 1_000_000, self.sensor) as f64).sum();
        sum / 8.0
    }

    fn set_pwm(&mut self, m: &mut Machine, t: Ns, value: f64) {
        let now = t as f64 * 1e-9;
        let value = if self.target <= 0.0 { 0.0 } else { value };
        if (now < self.next_pwm_time || self.last_pwm == 0.0)
            && (value - self.last_pwm).abs() < 0.05
        {
            return;
        }
        self.next_pwm_time = now + REPORT_S + 0.75 * 5.0;
        self.last_pwm = value;
        // The change lands one report later; until then the old power stays on.
        m.heater(t + (REPORT_S * 1e9) as Ns, self.heater, value as f32);
    }

    /// One reading and the output it leads to. Call every 0.3 s.
    pub fn update(&mut self, m: &mut Machine, t: Ns) -> f64 {
        let temp = self.read(m, t);
        let slope = (self.prev_slope * (1.0 - REPORT_S) + (temp - self.prev_temp)) / 1.0;
        let error = self.target - temp;
        let limit = self.max_power / self.ki;
        let integral = (self.prev_integral + error * REPORT_S).clamp(0.0, limit);
        let out = self.kp * error + self.ki * integral - self.kd * slope;
        let bounded = out.clamp(0.0, self.max_power);
        self.set_pwm(m, t, bounded);
        self.prev_temp = temp;
        self.prev_slope = slope;
        if out == bounded {
            self.prev_integral = integral;
        }
        self.smoothed += (temp - self.smoothed) * REPORT_S;
        temp
    }

    pub fn start(&mut self, m: &mut Machine, t: Ns) {
        self.prev_temp = self.read(m, t);
        self.smoothed = self.prev_temp;
    }
}

/// Klipper's `verify_heater` with its default settings.
pub struct VerifyHeater {
    gain_time: f64,
    approaching: bool,
    starting: bool,
    last_target: f64,
    goal_temp: f64,
    goal_time: f64,
    error: f64,
    /// Highest count while holding a target. 120 is a shutdown.
    pub worst_error: f64,
}

impl VerifyHeater {
    fn new(gain_time: f64) -> Self {
        Self {
            gain_time,
            approaching: false,
            starting: false,
            last_target: 0.0,
            goal_temp: 0.0,
            goal_time: f64::INFINITY,
            error: 0.0,
            worst_error: 0.0,
        }
    }

    /// Call once a second. False is Klipper's "not heating at expected rate" shutdown.
    pub fn is_ok(&mut self, now: f64, temp: f64, target: f64) -> bool {
        if temp >= target - 5.0 || target <= 0.0 {
            self.approaching = false;
            self.starting = false;
            if temp <= target + 5.0 {
                self.error = 0.0;
            }
            self.last_target = target;
            return true;
        }
        self.error += target - 5.0 - temp;
        if !self.approaching {
            if target != self.last_target {
                self.approaching = true;
                self.starting = true;
                self.goal_temp = temp + 2.0;
                self.goal_time = now + self.gain_time;
            } else {
                self.worst_error = self.worst_error.max(self.error);
                if self.error >= 120.0 {
                    return false;
                }
            }
        } else if temp >= self.goal_temp {
            self.starting = false;
            self.error = 0.0;
            self.goal_temp = temp + 2.0;
            self.goal_time = now + self.gain_time;
        } else if now >= self.goal_time {
            self.approaching = false;
        } else if self.starting {
            self.goal_temp = self.goal_temp.min(temp + 2.0);
        }
        self.last_target = target;
        true
    }
}

/// Klipper's PID_CALIBRATE. Returns Kp, Ki and Kd as `SAVE_CONFIG` writes them.
pub fn pid_calibrate(m: &mut Machine, t: &mut Ns, name: &str, max_power: f64, target: f64) -> [f64; 3] {
    let h = KlipperHeater::new(m, name, [1.0; 3], max_power);
    let mut heating = false;
    let mut goal = target;
    let mut peak = (0.0, 0.0);
    let mut peaks: Vec<(f64, f64)> = Vec::new();
    while heating || peaks.len() < 12 {
        let temp = h.read(m, *t);
        let now = *t as f64 * 1e-9;
        if heating && temp >= goal {
            heating = false;
            peaks.push(peak);
            peak.0 = f64::MIN;
            goal = target;
        } else if !heating && temp <= goal {
            heating = true;
            peaks.push(peak);
            peak.0 = f64::MAX;
            goal = target + 5.0;
        }
        if (heating && temp < peak.0) || (!heating && temp > peak.0) {
            peak = (temp, now);
        }
        let power = if heating { max_power } else { 0.0 };
        m.heater(*t + (REPORT_S * 1e9) as Ns, h.heater, power as f32);
        *t += (REPORT_S * 1e9) as Ns;
        assert!(now < 7200.0, "autotune never finished");
    }
    let mut cycles: Vec<(f64, usize)> =
        (4..peaks.len()).map(|i| (peaks[i].1 - peaks[i - 2].1, i)).collect();
    cycles.sort_by(|a, b| a.0.total_cmp(&b.0));
    let (tu, i) = cycles[cycles.len() / 2];
    let amplitude = 0.5 * (peaks[i].0 - peaks[i - 1].0).abs();
    let ku = 4.0 * max_power / (std::f64::consts::PI * amplitude);
    let kp = 0.6 * ku * 255.0;
    [kp, kp / (0.5 * tu), kp * 0.125 * tu]
}
