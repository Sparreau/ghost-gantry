//! The machine, shared between the boards (through `World`) and the browser's state.

use sim_machine::Machine;
use sim_types::{Id, Ns, World};
use std::sync::{Arc, Mutex, MutexGuard};

/// Only one thread runs at a time inside `Sim`, so this lock never waits there.
#[derive(Clone)]
pub struct Shared(Arc<Mutex<Machine>>);

impl Shared {
    pub fn new(machine: Machine) -> Shared {
        Shared(Arc::new(Mutex::new(machine)))
    }

    pub fn lock(&self) -> MutexGuard<'_, Machine> {
        self.0.lock().expect("the machine panicked")
    }
}

impl World for Shared {
    fn step(&mut self, t: Ns, motor: Id, forward: bool, microsteps: u16) {
        self.lock().step(t, motor, forward, microsteps)
    }
    fn motor_power(&mut self, t: Ns, motor: Id, enabled: bool, amps: f32) {
        self.lock().motor_power(t, motor, enabled, amps)
    }
    fn heater(&mut self, t: Ns, heater: Id, duty: f32) {
        self.lock().heater(t, heater, duty)
    }
    fn fan(&mut self, t: Ns, fan: Id, duty: f32) {
        self.lock().fan(t, fan, duty)
    }
    fn fan_rps(&mut self, t: Ns, fan: Id) -> f32 {
        self.lock().fan_rps(t, fan)
    }
    fn temperature(&mut self, t: Ns, sensor: Id) -> f32 {
        self.lock().temperature(t, sensor)
    }
    fn switch(&mut self, t: Ns, switch: Id) -> bool {
        self.lock().switch(t, switch)
    }
    fn accel(&mut self, t: Ns) -> [f32; 3] {
        self.lock().accel(t)
    }
    fn motor_load(&mut self, t: Ns, motor: Id) -> f32 {
        self.lock().motor_load(t, motor)
    }
}
