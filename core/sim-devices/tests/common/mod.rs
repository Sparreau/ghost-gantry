//! A stand-in for the firmware side: a clock, pins and a scripted world, plus the parts of
//! Klipper's firmware that talk to devices (`klipper.rs`).

#![allow(dead_code)]

pub mod klipper;

use serde_json::Value;
use sim_types::{BoardId, Device, Drive, Id, Ns, Pin, Pull, World};
use std::collections::HashMap;

pub fn pin(name: &str) -> Pin {
    sim_devices::parse_pin(&format!("board:{name}"), |_| Some(BoardId(0))).unwrap()
}

/// Messages and numbers made by Klipper's own host code. See `klipper_vectors.py`.
pub fn vectors() -> Value {
    serde_json::from_str(include_str!("../klipper_vectors.json")).unwrap()
}

pub fn unhex(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

/// Records what devices tell the machine, and answers with whatever the test set.
#[derive(Default)]
pub struct TestWorld {
    now: Ns,
    pub steps: Vec<(Ns, Id, bool, u16)>,
    pub power: Vec<(Id, bool, f32)>,
    pub heater: Vec<(Ns, f32)>,
    pub fan: Vec<(Ns, f32)>,
    pub rps: f32,
    pub celsius: f32,
    pub triggered: bool,
    pub accel: Option<fn(Ns) -> [f32; 3]>,
    pub load: f32,
}

impl TestWorld {
    fn at(&mut self, t: Ns) {
        assert!(t >= self.now, "time went back from {} to {t}", self.now);
        self.now = t;
    }

    /// Net microsteps, forward positive.
    pub fn position(&self) -> i64 {
        self.steps.iter().map(|s| if s.2 { 1 } else { -1 }).sum()
    }
}

impl World for TestWorld {
    fn step(&mut self, t: Ns, motor: Id, forward: bool, microsteps: u16) {
        self.at(t);
        self.steps.push((t, motor, forward, microsteps));
    }
    fn motor_power(&mut self, t: Ns, motor: Id, enabled: bool, amps: f32) {
        self.at(t);
        self.power.push((motor, enabled, amps));
    }
    fn heater(&mut self, t: Ns, _heater: Id, duty: f32) {
        self.at(t);
        self.heater.push((t, duty));
    }
    fn fan(&mut self, t: Ns, _fan: Id, duty: f32) {
        self.at(t);
        self.fan.push((t, duty));
    }
    fn fan_rps(&mut self, t: Ns, _fan: Id) -> f32 {
        self.at(t);
        self.rps
    }
    fn temperature(&mut self, t: Ns, _sensor: Id) -> f32 {
        self.at(t);
        self.celsius
    }
    fn switch(&mut self, t: Ns, _switch: Id) -> bool {
        self.at(t);
        self.triggered
    }
    fn accel(&mut self, t: Ns) -> [f32; 3] {
        self.at(t);
        self.accel.map_or([0.0, 0.0, 9.80665], |f| f(t))
    }
    fn motor_load(&mut self, t: Ns, _motor: Id) -> f32 {
        self.at(t);
        self.load
    }
}

/// One device on a bench: runs its events in time order around what the firmware does, as the
/// scheduler will.
pub struct Bench<D: Device + ?Sized> {
    pub t: Ns,
    pub hz: u64,
    pub device: Box<D>,
    pub world: TestWorld,
    drives: HashMap<Pin, Drive>,
}

impl<D: Device + ?Sized> Bench<D> {
    pub fn new(device: D, hz: u64) -> Self
    where
        D: Sized,
    {
        Self::boxed(Box::new(device), hz)
    }

    pub fn boxed(device: Box<D>, hz: u64) -> Self {
        Bench {
            t: 0,
            hz,
            device,
            world: TestWorld::default(),
            drives: HashMap::new(),
        }
    }

    pub fn advance_to(&mut self, t: Ns) {
        assert!(t >= self.t);
        while let Some(event) = self.device.next_event().filter(|&event| event <= t) {
            self.t = self.t.max(event);
            self.device.on_event(self.t, &mut self.world);
        }
        self.t = t;
    }

    pub fn advance(&mut self, ns: Ns) {
        self.advance_to(self.t + ns);
    }

    pub fn drive(&mut self, pin: Pin, drive: Drive) {
        self.drives.insert(pin, drive);
        self.device.on_pin(self.t, pin, drive, &mut self.world);
    }

    pub fn write(&mut self, pin: Pin, level: bool) {
        self.drive(pin, if level { Drive::High } else { Drive::Low });
    }

    pub fn toggle(&mut self, pin: Pin) {
        let high = self.drives.get(&pin) == Some(&Drive::High);
        self.write(pin, !high);
    }

    /// What the firmware's `gpio_in_read` returns.
    pub fn read(&mut self, pin: Pin) -> bool {
        match self.drives.get(&pin) {
            Some(Drive::High) => true,
            Some(Drive::Low) => false,
            Some(Drive::Input(pull)) => {
                let level = self.device.read_pin(self.t, pin, &mut self.world);
                level.unwrap_or(*pull == Pull::Up)
            }
            None => panic!("read before the pin was set up"),
        }
    }

    pub fn control(&mut self, command: &str) {
        self.device
            .control(self.t, command, &mut self.world)
            .unwrap();
    }

    pub fn status(&self) -> Value {
        serde_json::from_str(&self.device.status_json().unwrap()).unwrap()
    }
}
