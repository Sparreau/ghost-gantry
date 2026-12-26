//! Switches, buttons and the display's knob.

use serde_json::{json, Value};
use sim_types::{Device, Id, Ns, Pin, World};
use std::collections::VecDeque;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Contact {
    /// Closed when triggered.
    NormallyOpen,
    /// Opens when triggered.
    NormallyClosed,
}

/// How a switch reaches the pin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwitchWiring {
    /// Two bare contacts between the pin and ground or supply. While they're apart the pin takes
    /// the level of the board's resistor, if there is one, else the firmware's own pull.
    Contacts {
        contact: Contact,
        to_supply: bool,
        board_pull: Option<bool>,
    },
    /// A sensor with its own electronics, which always drives the pin.
    Powered { high_when_triggered: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    None,
    /// The signal wire is broken. Only the pulls are left.
    Open,
    Stuck(bool),
}

/// An endstop, Tap's optical sensor, a filament sensor or any other on/off sensor.
pub struct Switch {
    name: String,
    pin: Pin,
    switch: Id,
    wiring: SwitchWiring,
    fault: Fault,
}

impl Switch {
    pub fn new(name: &str, pin: Pin, switch: Id, wiring: SwitchWiring) -> Self {
        Switch {
            name: name.into(),
            pin,
            switch,
            wiring,
            fault: Fault::None,
        }
    }

    fn level(&self, triggered: bool) -> Option<bool> {
        match self.wiring {
            SwitchWiring::Contacts {
                contact,
                to_supply,
                board_pull,
            } => {
                let closed = triggered == (contact == Contact::NormallyOpen);
                if closed && self.fault != Fault::Open {
                    Some(to_supply)
                } else {
                    board_pull
                }
            }
            SwitchWiring::Powered {
                high_when_triggered,
            } => (self.fault != Fault::Open).then_some(triggered == high_when_triggered),
        }
    }
}

impl Device for Switch {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }

    fn read_pin(&mut self, t: Ns, pin: Pin, w: &mut dyn World) -> Option<bool> {
        if pin != self.pin {
            return None;
        }
        let triggered = match self.fault {
            Fault::Stuck(triggered) => triggered,
            _ => w.switch(t, self.switch),
        };
        self.level(triggered)
    }

    /// `{"fault": "none" | "open" | "stuck_on" | "stuck_off"}`
    fn control(&mut self, _t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        self.fault = match command["fault"].as_str() {
            Some("none") => Fault::None,
            Some("open") => Fault::Open,
            Some("stuck_on") => Fault::Stuck(true),
            Some("stuck_off") => Fault::Stuck(false),
            _ => return Err(format!("{}: unknown command {command}", self.name)),
        };
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        let fault = match self.fault {
            Fault::None => "none",
            Fault::Open => "open",
            Fault::Stuck(true) => "stuck_on",
            Fault::Stuck(false) => "stuck_off",
        };
        Some(json!({"fault": fault}).to_string())
    }
}

/// A push button between the pin and ground, worked from the screen. It relies on the firmware's
/// pull-up.
pub struct Button {
    name: String,
    pin: Pin,
    pressed: bool,
    /// Let go by itself at this time.
    release_at: Option<Ns>,
}

impl Button {
    pub fn new(name: &str, pin: Pin) -> Self {
        Button {
            name: name.into(),
            pin,
            pressed: false,
            release_at: None,
        }
    }
}

impl Device for Button {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }

    fn read_pin(&mut self, _t: Ns, pin: Pin, _w: &mut dyn World) -> Option<bool> {
        (pin == self.pin && self.pressed).then_some(false)
    }

    fn next_event(&self) -> Option<Ns> {
        self.release_at
    }

    fn on_event(&mut self, t: Ns, _w: &mut dyn World) {
        if self.release_at.is_some_and(|at| at <= t) {
            self.release_at = None;
            self.pressed = false;
        }
    }

    /// `{"pressed": true | false}` or `{"click_ms": 100}`
    fn control(&mut self, t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        if let Some(pressed) = command["pressed"].as_bool() {
            self.pressed = pressed;
            self.release_at = None;
        } else if let Some(ms) = command["click_ms"].as_u64() {
            self.pressed = true;
            self.release_at = Some(t + ms.min(60_000) * 1_000_000);
        } else {
            return Err(format!("{}: unknown command {command}", self.name));
        }
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        Some(json!({"pressed": self.pressed}).to_string())
    }
}

/// A knob with two contacts to ground that open and close a quarter cycle apart. It relies on the
/// firmware's pull-ups.
pub struct Encoder {
    name: String,
    a: Pin,
    b: Pin,
    steps_per_detent: u32,
    step_time: Ns,
    /// Quarter cycles turned so far. Clockwise counts up.
    position: i64,
    /// Turns still to come, as single quarter cycles.
    queue: VecDeque<i64>,
    next_step: Option<Ns>,
}

impl Encoder {
    /// Pins in the order of Klipper's `encoder_pins`. `step_time` is how long each of the
    /// contacts' states lasts while the knob turns.
    pub fn new(name: &str, a: Pin, b: Pin, steps_per_detent: u32, step_time: Ns) -> Self {
        Encoder {
            name: name.into(),
            a,
            b,
            steps_per_detent,
            step_time,
            position: 0,
            queue: VecDeque::new(),
            next_step: None,
        }
    }

    /// Both contacts apart at rest; turning clockwise closes B first.
    fn closed(&self) -> (bool, bool) {
        match self.position.rem_euclid(4) {
            0 => (false, false),
            1 => (false, true),
            2 => (true, true),
            _ => (true, false),
        }
    }
}

impl Device for Encoder {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.a, self.b]
    }

    fn read_pin(&mut self, _t: Ns, pin: Pin, _w: &mut dyn World) -> Option<bool> {
        let (a, b) = self.closed();
        ((pin == self.a && a) || (pin == self.b && b)).then_some(false)
    }

    fn next_event(&self) -> Option<Ns> {
        self.next_step
    }

    fn on_event(&mut self, t: Ns, _w: &mut dyn World) {
        while let Some(at) = self.next_step.filter(|&at| at <= t) {
            self.position += self.queue.pop_front().unwrap_or(0);
            self.next_step = (!self.queue.is_empty()).then_some(at + self.step_time);
        }
    }

    /// `{"turn": 3}` turns three clicks clockwise; negative is counterclockwise.
    fn control(&mut self, t: Ns, command: &str, _w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        let turn = command["turn"]
            .as_i64()
            .filter(|n| n.abs() <= 1000)
            .ok_or_else(|| format!("{}: unknown command {command}", self.name))?;
        let steps = turn.unsigned_abs() as usize * self.steps_per_detent as usize;
        self.queue.extend(std::iter::repeat_n(turn.signum(), steps));
        if self.next_step.is_none() && !self.queue.is_empty() {
            self.next_step = Some(t + self.step_time);
        }
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        let clicks = self.position.div_euclid(self.steps_per_detent as i64);
        Some(json!({"clicks": clicks, "turning": self.next_step.is_some()}).to_string())
    }
}
