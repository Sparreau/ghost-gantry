//! STAND-IN for `sim-machine`, only for proving that the boards work: `simd --stub-machine`.
//!
//! It has a Voron 2.4's motors and gearing, a level gantry, switches at fixed places and heaters
//! that warm up. No sag, ringing, skipped steps, plastic or beads.

use sim_types::{Id, Ns, World};

/// Tap's true trigger height, on purpose between two microsteps of 2.5 um.
pub const TAP_TRIGGER_MM: f64 = -1.4991;
const X_ENDSTOP_MM: f64 = 330.4;
const Y_ENDSTOP_MM: f64 = 335.3;
const ROOM_C: f64 = 25.0;

/// mm per full turn, and which DIR level moves it the positive way, in this order:
/// stepper_x, stepper_y, stepper_z, z1, z2, z3, extruder.
const MOTORS: [(f64, bool); 7] = [
    (40.0, false),
    (40.0, false),
    (8.0, false),
    (8.0, true),
    (8.0, false),
    (8.0, true),
    (46.9 / 9.0, true),
];
/// Degrees per second at full power, and the time constant in seconds: hotend, bed.
const HEATERS: [(f64, f64); 2] = [(3.0, 180.0), (0.8, 900.0)];

#[derive(Default)]
struct Heater {
    duty: f64,
    above_room: f64,
    updated: Ns,
}

pub struct StubMachine {
    /// Position of each motor, counted in 1/256 steps so nothing is rounded.
    at: [i64; 7],
    start_mm: [f64; 7],
    heaters: [Heater; 2],
    fans: [f32; 7],
    tap: bool,
    /// When Tap closed, until the firmware has looked at it, and until the next Z step.
    unseen: Option<Ns>,
    unstepped: Option<Ns>,
    pub steps: u64,
}

impl StubMachine {
    pub fn new() -> StubMachine {
        let (x, y, z) = (120.0, 90.0, 20.0);
        StubMachine {
            at: [0; 7],
            start_mm: [x + y, x - y, z, z, z, z, 0.0],
            heaters: Default::default(),
            fans: [0.0; 7],
            tap: false,
            unseen: None,
            unstepped: None,
            steps: 0,
        }
    }

    fn mm(&self, motor: usize) -> f64 {
        self.start_mm[motor] + self.at[motor] as f64 * MOTORS[motor].0 / (200.0 * 256.0)
    }

    pub fn xyz(&self) -> [f64; 3] {
        let (a, b) = (self.mm(0), self.mm(1));
        let z = (2..6).map(|m| self.mm(m)).sum::<f64>() / 4.0;
        [(a + b) / 2.0, (a - b) / 2.0, z]
    }

    fn warm(&mut self, t: Ns, heater: usize) {
        let h = &mut self.heaters[heater];
        let (rate, tau) = HEATERS[heater];
        let settled = h.duty * rate * tau;
        let decay = (-((t - h.updated) as f64) * 1e-9 / tau).exp();
        h.above_room = settled + (h.above_room - settled) * decay;
        h.updated = t;
    }
}

impl World for StubMachine {
    fn step(&mut self, t: Ns, motor: Id, forward: bool, microsteps: u16) {
        let m = motor as usize;
        let size = 256 / microsteps as i64;
        self.at[m] += if forward == MOTORS[m].1 { size } else { -size };
        self.steps += 1;
        if m == 2 {
            if let Some(closed) = self.unstepped.take() {
                eprintln!("stub: next Z step {} us after tap closed", (t - closed) as f64 * 1e-3);
            }
        }
        if (2..6).contains(&m) {
            let z = self.xyz()[2];
            let tap = z <= TAP_TRIGGER_MM;
            if tap != self.tap {
                self.tap = tap;
                self.unseen = tap.then_some(t);
                self.unstepped = tap.then_some(t);
                let what = if tap { "closed" } else { "opened" };
                eprintln!("stub: tap {what} at t={:.6} z={z:.5}", t as f64 * 1e-9);
            }
        }
    }
    fn motor_power(&mut self, _: Ns, _: Id, _: bool, _: f32) {}
    fn heater(&mut self, t: Ns, heater: Id, duty: f32) {
        self.warm(t, heater as usize);
        self.heaters[heater as usize].duty = duty as f64;
    }
    fn fan(&mut self, _: Ns, fan: Id, duty: f32) {
        self.fans[fan as usize] = duty;
    }
    fn fan_rps(&mut self, _: Ns, fan: Id) -> f32 {
        self.fans[fan as usize] * 100.0
    }
    fn temperature(&mut self, t: Ns, sensor: Id) -> f32 {
        match sensor as usize {
            s @ 0..2 => {
                self.warm(t, s);
                (ROOM_C + self.heaters[s].above_room) as f32
            }
            4 | 5 => 42.0,
            _ => ROOM_C as f32,
        }
    }
    fn switch(&mut self, t: Ns, switch: Id) -> bool {
        if switch == 2 {
            if let Some(closed) = self.unseen.take() {
                eprintln!("stub: tap seen {} us after it closed", (t - closed) as f64 * 1e-3);
            }
        }
        let [x, y, _] = self.xyz();
        match switch {
            0 => x >= X_ENDSTOP_MM,
            1 => y >= Y_ENDSTOP_MM,
            2 => self.tap,
            // Filament is loaded
            _ => true,
        }
    }
    fn accel(&mut self, _: Ns) -> [f32; 3] {
        [0.0, 0.0, 9.80665]
    }
    fn motor_load(&mut self, _: Ns, _: Id) -> f32 {
        0.1
    }
}
