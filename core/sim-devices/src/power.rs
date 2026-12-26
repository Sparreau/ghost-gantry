//! Loads switched by a transistor: heaters, fans, lights and the beeper. Each takes hardware PWM
//! as a duty, or software PWM as edges.

use crate::wire::{level, DutyMeter};
use serde_json::{json, Value};
use sim_types::{Device, Drive, Id, Ns, Pin, World};

/// The transistor on an output pin. The board holds it off until the firmware takes the pin.
struct Output {
    pin: Pin,
    active_low: bool,
    meter: DutyMeter,
    /// A fault's name, and the duty the load gets whatever the pin does.
    fault: Option<(&'static str, f32)>,
}

impl Output {
    fn new(pin: Pin, active_low: bool) -> Self {
        Output {
            pin,
            active_low,
            meter: DutyMeter::default(),
            fault: None,
        }
    }

    /// What the load gets.
    fn duty(&self) -> f32 {
        self.fault.map_or(self.meter.duty(), |(_, duty)| duty)
    }

    /// `{"fault": "none"}` or one of `faults`. Returns the duty the load gets from now on.
    fn control(&mut self, command: &str, faults: &[(&'static str, f32)]) -> Result<f32, String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        let name = command["fault"].as_str().unwrap_or_default();
        let fault = faults.iter().copied().find(|fault| fault.0 == name);
        if fault.is_none() && name != "none" {
            return Err(format!("unknown command {command}"));
        }
        self.fault = fault;
        Ok(self.duty())
    }

    fn status(&self) -> Option<String> {
        let fault = self.fault.map_or("none", |fault| fault.0);
        Some(json!({"duty": self.duty(), "fault": fault}).to_string())
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive) -> Option<f32> {
        if pin != self.pin {
            return None;
        }
        self.meter
            .on_level(t, level(drive, self.active_low) != self.active_low)
    }

    fn on_pwm(&mut self, pin: Pin, duty: f32) -> Option<f32> {
        if pin != self.pin {
            return None;
        }
        let duty = if self.active_low { 1.0 - duty } else { duty };
        self.meter.set(duty)
    }
}

pub struct Heater {
    name: String,
    output: Output,
    heater: Id,
}

impl Heater {
    pub fn new(name: &str, pin: Pin, heater: Id, active_low: bool) -> Self {
        Heater {
            name: name.into(),
            output: Output::new(pin, active_low),
            heater,
        }
    }

    fn report(&self, t: Ns, duty: Option<f32>, w: &mut dyn World) {
        if let Some(duty) = duty.filter(|_| self.output.fault.is_none()) {
            w.heater(t, self.heater, duty);
        }
    }
}

impl Device for Heater {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.output.pin]
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, w: &mut dyn World) {
        let duty = self.output.on_pin(t, pin, drive);
        self.report(t, duty, w);
    }

    fn on_pwm(&mut self, t: Ns, pin: Pin, duty: f32, w: &mut dyn World) {
        let duty = self.output.on_pwm(pin, duty);
        self.report(t, duty, w);
    }

    fn next_event(&self) -> Option<Ns> {
        self.output.meter.deadline()
    }

    fn on_event(&mut self, t: Ns, w: &mut dyn World) {
        let duty = self.output.meter.on_deadline(t);
        self.report(t, duty, w);
    }

    /// `{"fault": "none" | "open" | "stuck_on"}`: unplugged, or a failed transistor that never
    /// switches off.
    fn control(&mut self, t: Ns, command: &str, w: &mut dyn World) -> Result<(), String> {
        let duty = self
            .output
            .control(command, &[("open", 0.0), ("stuck_on", 1.0)]);
        w.heater(
            t,
            self.heater,
            duty.map_err(|e| format!("{}: {e}", self.name))?,
        );
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        self.output.status()
    }
}

/// The speed signal: an open collector that pulls low for half of each pulse, with a pull-up on
/// the board.
struct Tachometer {
    pin: Pin,
    pulses_per_turn: f32,
    /// Pulses since the start; only the fraction matters.
    phase: f64,
    last: Ns,
}

pub struct Fan {
    name: String,
    output: Output,
    fan: Id,
    tach: Option<Tachometer>,
}

impl Fan {
    pub fn new(name: &str, pin: Pin, fan: Id, active_low: bool) -> Self {
        Fan {
            name: name.into(),
            output: Output::new(pin, active_low),
            fan,
            tach: None,
        }
    }

    pub fn with_tachometer(mut self, pin: Pin, pulses_per_turn: f32) -> Self {
        self.tach = Some(Tachometer {
            pin,
            pulses_per_turn,
            phase: 0.0,
            last: 0,
        });
        self
    }

    fn report(&self, t: Ns, duty: Option<f32>, w: &mut dyn World) {
        if let Some(duty) = duty.filter(|_| self.output.fault.is_none()) {
            w.fan(t, self.fan, duty);
        }
    }
}

impl Device for Fan {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        let mut pins = vec![self.output.pin];
        pins.extend(self.tach.as_ref().map(|tach| tach.pin));
        pins
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, w: &mut dyn World) {
        let duty = self.output.on_pin(t, pin, drive);
        self.report(t, duty, w);
    }

    fn on_pwm(&mut self, t: Ns, pin: Pin, duty: f32, w: &mut dyn World) {
        let duty = self.output.on_pwm(pin, duty);
        self.report(t, duty, w);
    }

    fn read_pin(&mut self, t: Ns, pin: Pin, w: &mut dyn World) -> Option<bool> {
        let tach = self.tach.as_mut().filter(|tach| tach.pin == pin)?;
        let pulses = w.fan_rps(t, self.fan) as f64 * tach.pulses_per_turn as f64;
        tach.phase = (tach.phase + pulses * (t - tach.last) as f64 * 1e-9).fract();
        tach.last = t;
        Some(tach.phase >= 0.5)
    }

    fn next_event(&self) -> Option<Ns> {
        self.output.meter.deadline()
    }

    fn on_event(&mut self, t: Ns, w: &mut dyn World) {
        let duty = self.output.meter.on_deadline(t);
        self.report(t, duty, w);
    }

    /// `{"fault": "none" | "stopped"}`: unplugged or jammed. The tachometer goes quiet too.
    fn control(&mut self, t: Ns, command: &str, w: &mut dyn World) -> Result<(), String> {
        let duty = self.output.control(command, &[("stopped", 0.0)]);
        w.fan(
            t,
            self.fan,
            duty.map_err(|e| format!("{}: {e}", self.name))?,
        );
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        self.output.status()
    }
}

/// A light with nothing physical behind it but its brightness: the case light, or a display's
/// backlight.
pub struct Light {
    name: String,
    output: Output,
}

impl Light {
    pub fn new(name: &str, pin: Pin, active_low: bool) -> Self {
        Light {
            name: name.into(),
            output: Output::new(pin, active_low),
        }
    }

    pub fn brightness(&self) -> f32 {
        self.output.meter.duty()
    }
}

impl Device for Light {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.output.pin]
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, _w: &mut dyn World) {
        self.output.on_pin(t, pin, drive);
    }

    fn on_pwm(&mut self, _t: Ns, pin: Pin, duty: f32, _w: &mut dyn World) {
        self.output.on_pwm(pin, duty);
    }

    fn next_event(&self) -> Option<Ns> {
        self.output.meter.deadline()
    }

    fn on_event(&mut self, t: Ns, _w: &mut dyn World) {
        self.output.meter.on_deadline(t);
    }

    fn status_json(&self) -> Option<String> {
        Some(json!({"brightness": self.brightness()}).to_string())
    }
}

/// A passive buzzer: it sounds at the PWM signal's own frequency.
pub struct Beeper {
    name: String,
    output: Output,
}

impl Beeper {
    pub fn new(name: &str, pin: Pin) -> Self {
        Beeper {
            name: name.into(),
            output: Output::new(pin, false),
        }
    }

    /// The tone being played, in hertz.
    pub fn tone(&self) -> Option<f64> {
        self.output.meter.period().map(|p| 1e9 / p as f64)
    }
}

impl Device for Beeper {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.output.pin]
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, _w: &mut dyn World) {
        self.output.on_pin(t, pin, drive);
    }

    fn on_pwm(&mut self, _t: Ns, pin: Pin, duty: f32, _w: &mut dyn World) {
        self.output.on_pwm(pin, duty);
    }

    fn next_event(&self) -> Option<Ns> {
        self.output.meter.deadline()
    }

    fn on_event(&mut self, t: Ns, _w: &mut dyn World) {
        self.output.meter.on_deadline(t);
    }

    fn status_json(&self) -> Option<String> {
        Some(json!({"hz": self.tone(), "duty": self.output.meter.duty()}).to_string())
    }
}
