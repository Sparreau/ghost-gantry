//! A bare machine and logging devices for the tests.
#![allow(dead_code)]

use sim_types::*;
use std::sync::{Arc, Mutex};

/// A machine where motor 0 moves one unit per step and switch 0 closes at position 0 or below.
#[derive(Default)]
pub struct TestWorld {
    pub position: i64,
}

impl World for TestWorld {
    fn step(&mut self, _: Ns, _: Id, forward: bool, _: u16) {
        self.position += if forward { 1 } else { -1 };
    }
    fn motor_power(&mut self, _: Ns, _: Id, _: bool, _: f32) {}
    fn heater(&mut self, _: Ns, _: Id, _: f32) {}
    fn fan(&mut self, _: Ns, _: Id, _: f32) {}
    fn fan_rps(&mut self, _: Ns, _: Id) -> f32 {
        0.0
    }
    fn temperature(&mut self, _: Ns, _: Id) -> f32 {
        25.0
    }
    fn switch(&mut self, _: Ns, _: Id) -> bool {
        self.position <= 0
    }
    fn accel(&mut self, _: Ns) -> [f32; 3] {
        [0.0, 0.0, 9.81]
    }
    fn motor_load(&mut self, _: Ns, _: Id) -> f32 {
        0.0
    }
}

pub type Log<T> = Arc<Mutex<Vec<T>>>;

/// Writes down everything the firmware does to a pin.
pub struct Probe {
    pub pin: Pin,
    pub log: Log<(Ns, Drive)>,
}

impl Device for Probe {
    fn name(&self) -> &str {
        "probe"
    }
    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }
    fn on_pin(&mut self, t: Ns, _: Pin, drive: Drive, _: &mut dyn World) {
        self.log.lock().unwrap().push((t, drive));
    }
}

/// Every edge on the step pin is a step down.
pub struct Motor(pub Pin);

impl Device for Motor {
    fn name(&self) -> &str {
        "motor"
    }
    fn pins(&self) -> Vec<Pin> {
        vec![self.0]
    }
    fn on_pin(&mut self, t: Ns, _: Pin, drive: Drive, w: &mut dyn World) {
        if matches!(drive, Drive::Low | Drive::High) {
            w.step(t, 0, false, 16);
        }
    }
}

pub struct Switch(pub Pin);

impl Device for Switch {
    fn name(&self) -> &str {
        "switch"
    }
    fn pins(&self) -> Vec<Pin> {
        vec![self.0]
    }
    fn read_pin(&mut self, t: Ns, _: Pin, w: &mut dyn World) -> Option<bool> {
        Some(w.switch(t, 0))
    }
}

pub fn pin(board: u8, port: char, num: u8) -> Pin {
    Pin { board: BoardId(board), port: port as u8 - b'A', num }
}

pub fn number(p: Pin) -> u32 {
    p.port as u32 * 16 + p.num as u32
}
