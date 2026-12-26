//! The contract between boards, devices and the machine. No logic beyond unit conversion.

/// Nanoseconds since the simulator started.
pub type Ns = u64;

/// Board clock ticks to time, rounded up, so `ns_to_ticks(ticks_to_ns(t)) == t`.
pub fn ticks_to_ns(ticks: u64, hz: u64) -> Ns {
    ((ticks as u128 * 1_000_000_000).div_ceil(hz as u128)) as Ns
}

/// Time to whole board clock ticks, rounded down.
pub fn ns_to_ticks(ns: Ns, hz: u64) -> u64 {
    (ns as u128 * hz as u128 / 1_000_000_000) as u64
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct BoardId(pub u8);

/// STM32-style pin: port 0 = A. `PB6` is port 1, number 6.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Pin {
    pub board: BoardId,
    pub port: u8,
    pub num: u8,
}

/// What the firmware is doing to a pin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Drive {
    Low,
    High,
    /// Not driven by the firmware. Reads come from devices, else from the pull.
    Input(Pull),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pull {
    None,
    Up,
    Down,
}

/// Index of a motor, heater, sensor and so on. Assigned from the build file, in order.
pub type Id = u16;

/// Sensor ids from here on are `World::reading`s.
pub const READINGS: Id = 0x8000;

/// An electronic part wired to one or more pins. It is told about pin changes and asked for input
/// levels at exact times. Calls arrive in time order. A device must never block or read a clock.
pub trait Device: Send {
    fn name(&self) -> &str;
    /// Pins this device wants to hear about or answers for.
    fn pins(&self) -> Vec<Pin>;
    /// The firmware changed how it drives a pin.
    fn on_pin(&mut self, _t: Ns, _pin: Pin, _drive: Drive, _w: &mut dyn World) {}
    /// Hardware PWM or software PWM set on a pin, 0 to 1. Software PWM may also arrive as edges.
    fn on_pwm(&mut self, _t: Ns, _pin: Pin, _duty: f32, _w: &mut dyn World) {}
    /// Level this device puts on the pin at `t`; `None` if it isn't driving it. When several
    /// devices share a pin, low wins: a bus idles high and only one of them talks at a time.
    fn read_pin(&mut self, _t: Ns, _pin: Pin, _w: &mut dyn World) -> Option<bool> {
        None
    }
    /// Voltage on an analog pin as a fraction of the reference, 0 to 1.
    fn read_adc(&mut self, _t: Ns, _pin: Pin, _w: &mut dyn World) -> Option<f32> {
        None
    }
    /// Next time this device wants `on_event`, if any. Asked again after every call to it.
    fn next_event(&self) -> Option<Ns> {
        None
    }
    fn on_event(&mut self, _t: Ns, _w: &mut dyn World) {}
    /// A person or a test does something to the part: turns a knob, presses a button, breaks a
    /// wire. JSON text; each device's documentation lists what it takes.
    fn control(&mut self, _t: Ns, _command: &str, _w: &mut dyn World) -> Result<(), String> {
        Err(format!("{} takes no commands", self.name()))
    }
    /// Anything worth showing: LED colors, display pixels, driver current. JSON text.
    fn status_json(&self) -> Option<String> {
        None
    }
}

/// The physical truth. Implemented by `sim-machine`. Every call carries the time it happens at;
/// the machine advances itself to that time first.
pub trait World {
    /// One microstep. `microsteps` is the driver's current setting; `forward` is the DIR level.
    fn step(&mut self, t: Ns, motor: Id, forward: bool, microsteps: u16);
    /// Driver turned on or off, and its run current in amps RMS.
    fn motor_power(&mut self, t: Ns, motor: Id, enabled: bool, amps: f32);
    /// 0 to 1 of the heater's rated power.
    fn heater(&mut self, t: Ns, heater: Id, duty: f32);
    /// 0 to 1 of full speed. The machine models spin-up.
    fn fan(&mut self, t: Ns, fan: Id, duty: f32);
    /// Actual fan speed in revolutions per second.
    fn fan_rps(&mut self, t: Ns, fan: Id) -> f32;
    /// Degrees C at a sensor.
    fn temperature(&mut self, t: Ns, sensor: Id) -> f32;
    /// Position of a part that a device measures, 0 to 1: a filament buffer's slider. It arrives as
    /// `temperature` of `READINGS + reading` where a wrapper around the machine doesn't know it.
    fn reading(&mut self, t: Ns, reading: Id) -> f32 {
        self.temperature(t, READINGS + reading)
    }
    /// Whether a switch, endstop, Tap or filament sensor is physically triggered.
    fn switch(&mut self, t: Ns, switch: Id) -> bool;
    /// Toolhead acceleration in m/s^2 along the printer's X, Y, Z, including gravity on Z.
    fn accel(&mut self, t: Ns) -> [f32; 3];
    /// Load on a motor from 0 (free) to 1 (about to skip), for StallGuard.
    fn motor_load(&mut self, t: Ns, motor: Id) -> f32;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticks_round_trip() {
        for hz in [180_000_000, 64_000_000] {
            for t in [0, 1, 2, 3, 12_345_678_901, u32::MAX as u64 * 100] {
                assert_eq!(ns_to_ticks(ticks_to_ns(t, hz), hz), t);
            }
        }
    }
}
