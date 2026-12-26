//! TMC2209 stepper driver: STEP, DIR and ENN pins, the single-wire UART and its registers.
//!
//! Register layout and behavior follow Klipper's `tmc2208.py`, `tmc2209.py` and `tmc.py`, and the
//! TMC2209 datasheet (rev. 1.09) where Klipper doesn't say.

use crate::wire::level;
use serde_json::{json, Value};
use sim_types::{Device, Drive, Id, Ns, Pin, World};

/// The chip's internal clock.
const CLOCK_HZ: u64 = 12_000_000;
/// With no step for this many clocks the motor counts as standing still (about 87 ms).
const STANDSTILL_CLOCKS: u64 = 1 << 20;
const TSTEP_MAX: u32 = 0xF_FFFF;

const GCONF: u8 = 0x00;
const GSTAT: u8 = 0x01;
const IFCNT: u8 = 0x02;
const SLAVECONF: u8 = 0x03;
const OTP_READ: u8 = 0x05;
const IOIN: u8 = 0x06;
const FACTORY_CONF: u8 = 0x07;
const IHOLD_IRUN: u8 = 0x10;
const TPOWERDOWN: u8 = 0x11;
const TSTEP: u8 = 0x12;
const TPWMTHRS: u8 = 0x13;
const TCOOLTHRS: u8 = 0x14;
const VACTUAL: u8 = 0x22;
const SGTHRS: u8 = 0x40;
const SG_RESULT: u8 = 0x41;
const COOLCONF: u8 = 0x42;
const MSCNT: u8 = 0x6A;
const MSCURACT: u8 = 0x6B;
const CHOPCONF: u8 = 0x6C;
const DRV_STATUS: u8 = 0x6F;
const PWMCONF: u8 = 0x70;
const PWM_SCALE: u8 = 0x71;
const PWM_AUTO: u8 = 0x72;

/// What the chip holds. Kept when the board resets; lost only when the driver loses power.
struct Registers {
    gconf: u32,
    gstat: u32,
    ifcnt: u8,
    slaveconf: u32,
    factory_conf: u32,
    ihold_irun: u32,
    tpowerdown: u32,
    tpwmthrs: u32,
    tcoolthrs: u32,
    vactual: u32,
    sgthrs: u32,
    coolconf: u32,
    chopconf: u32,
    pwmconf: u32,
    mscnt: u32,
}

impl Registers {
    fn power_up() -> Self {
        Registers {
            gconf: 0x0000_0101, // current scaled by VREF, step pulse filter on
            gstat: 0x1,         // "reset": Klipper reads and clears this
            ifcnt: 0,
            slaveconf: 0,
            factory_conf: 0x0C,
            ihold_irun: 0x0001_1F10,
            tpowerdown: 20,
            tpwmthrs: 0,
            tcoolthrs: 0,
            vactual: 0,
            sgthrs: 0,
            coolconf: 0,
            chopconf: 0x1000_0053,
            pwmconf: 0xC10D_0024,
            mscnt: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Fault {
    #[default]
    None,
    /// UART wire broken: the chip hears nothing and never answers.
    UartOpen,
    /// Too hot: the chip switches the motor off and reports it.
    Overtemperature,
    /// A motor wire is broken.
    OpenLoad,
}

#[derive(Clone, Copy, Debug)]
pub struct Tmc2209Pins {
    pub step: Pin,
    pub dir: Pin,
    pub enable: Pin,
    pub uart: Pin,
    pub diag: Option<Pin>,
}

pub struct Tmc2209 {
    name: String,
    pins: Tmc2209Pins,
    motor: Id,
    /// Set by the MS1 and MS2 pins, 0 to 3.
    address: u8,
    /// Ohms, without the 0.02 inside the chip.
    sense_resistor: f32,
    regs: Registers,
    uart: Uart,
    fault: Fault,
    step: bool,
    dir: bool,
    /// ENN is active low.
    enn: bool,
    last_step: Option<Ns>,
    /// Time between the last two steps, for TSTEP.
    step_interval: Option<Ns>,
    steps: u64,
    reported: (bool, f32),
}

impl Tmc2209 {
    pub fn new(name: &str, pins: Tmc2209Pins, motor: Id, address: u8, sense_resistor: f32) -> Self {
        Tmc2209 {
            name: name.into(),
            pins,
            motor,
            address,
            sense_resistor,
            regs: Registers::power_up(),
            uart: Uart::default(),
            fault: Fault::None,
            step: false,
            dir: false,
            enn: true,
            last_step: None,
            step_interval: None,
            steps: 0,
            reported: (false, 0.0),
        }
    }

    pub fn microsteps(&self) -> u16 {
        if self.regs.gconf & 1 << 7 == 0 {
            // mstep_reg_select is off: the MS1 and MS2 pins decide.
            return [8, 32, 64, 16][self.address as usize & 3];
        }
        256 >> (self.regs.chopconf >> 24 & 0xF).min(8)
    }

    /// Step on both edges of the STEP pin.
    fn both_edges(&self) -> bool {
        self.regs.chopconf & 1 << 29 != 0
    }

    /// Amps RMS for a 0-31 current setting.
    fn amps(&self, setting: u32) -> f32 {
        let vref = if self.regs.chopconf & 1 << 17 != 0 {
            0.18
        } else {
            0.32
        };
        (setting + 1) as f32 * vref
            / (32.0 * (self.sense_resistor + 0.020) * std::f32::consts::SQRT_2)
    }

    pub fn run_amps(&self) -> f32 {
        self.amps(self.regs.ihold_irun >> 8 & 0x1F)
    }

    pub fn hold_amps(&self) -> f32 {
        self.amps(self.regs.ihold_irun & 0x1F)
    }

    pub fn enabled(&self) -> bool {
        let toff = self.regs.chopconf & 0xF;
        !self.enn && toff != 0 && self.fault != Fault::Overtemperature
    }

    fn report_power(&mut self, t: Ns, w: &mut dyn World) {
        let now = (self.enabled(), self.run_amps());
        if now != self.reported {
            self.reported = now;
            w.motor_power(t, self.motor, now.0, now.1);
        }
    }

    fn take_step(&mut self, t: Ns, w: &mut dyn World) {
        let microsteps = self.microsteps();
        let forward = self.dir ^ (self.regs.gconf & 1 << 3 != 0);
        // The table runs backward while DIR is high. Klipper counts on this to match the driver's
        // phase to its own position (`tmc.py`, `_handle_sync_mcu_pos`).
        let change = 256 / microsteps as u32;
        self.regs.mscnt = if forward {
            self.regs.mscnt.wrapping_sub(change)
        } else {
            self.regs.mscnt + change
        } & 0x3FF;
        self.step_interval = self.last_step.map(|last| t - last);
        self.last_step = Some(t);
        self.steps += 1;
        w.step(t, self.motor, forward, microsteps);
    }

    fn standstill(&self, t: Ns) -> bool {
        self.last_step
            .is_none_or(|last| clocks(t - last) >= STANDSTILL_CLOCKS)
    }

    /// Clocks per 1/256 step.
    pub fn tstep(&self, t: Ns) -> u32 {
        match self.step_interval {
            Some(interval) if !self.standstill(t) => {
                // A step that's overdue means the motor has slowed down.
                let interval = interval.max(t - self.last_step.unwrap_or(t));
                (clocks(interval) * self.microsteps() as u64 / 256).min(TSTEP_MAX as u64) as u32
            }
            _ => TSTEP_MAX,
        }
    }

    fn stealthchop(&self, t: Ns) -> bool {
        self.regs.gconf & 1 << 2 == 0 && self.tstep(t) >= self.regs.tpwmthrs
    }

    /// StallGuard: 510 is free, 0 is stalled. Only measured in StealthChop, while moving.
    fn stallguard(&self, t: Ns, w: &mut dyn World) -> u32 {
        if !self.enabled() || self.standstill(t) || !self.stealthchop(t) {
            return 0;
        }
        let load = w.motor_load(t, self.motor).clamp(0.0, 1.0);
        ((1.0 - load) * 255.0).round() as u32 * 2
    }

    fn diag(&self, t: Ns, w: &mut dyn World) -> bool {
        let tstep = self.tstep(t);
        self.fault == Fault::Overtemperature
            || (self.enabled()
                && !self.standstill(t)
                && self.stealthchop(t)
                && self.regs.tcoolthrs >= tstep
                && self.stallguard(t, w) <= self.regs.sgthrs * 2)
    }

    fn read(&self, t: Ns, register: u8, w: &mut dyn World) -> u32 {
        let r = &self.regs;
        match register {
            GCONF => r.gconf,
            GSTAT => r.gstat,
            IFCNT => r.ifcnt as u32,
            OTP_READ => 0x0C, // factory clock trim, as in FACTORY_CONF
            IOIN => {
                0x21 << 24
                    | (self.enn as u32)
                    | (self.address as u32 & 1) << 2
                    | (self.address as u32 >> 1 & 1) << 3
                    | (self.diag(t, w) as u32) << 4
                    | 1 << 6 // the UART line idles high
                    | (self.step as u32) << 7
                    | (self.dir as u32) << 9
            }
            FACTORY_CONF => r.factory_conf,
            TSTEP => self.tstep(t),
            SG_RESULT => self.stallguard(t, w),
            MSCNT => r.mscnt,
            MSCURACT => {
                let angle = (r.mscnt as f64 + 0.5) / 1024.0 * std::f64::consts::TAU;
                let a = (247.0 * angle.sin()).round() as i32 as u32 & 0x1FF;
                let b = (247.0 * angle.cos()).round() as i32 as u32 & 0x1FF;
                b << 16 | a
            }
            CHOPCONF => r.chopconf,
            DRV_STATUS => self.drv_status(t),
            PWMCONF => r.pwmconf,
            // The chip tunes these while it runs. Shown by DUMP_TMC only, so the values Klipper
            // configured stand in for tuned ones.
            PWM_SCALE => (r.pwmconf & 0xFF) + (r.pwmconf >> 8 & 0xFF),
            PWM_AUTO => (r.pwmconf >> 8 & 0xFF) << 16 | r.pwmconf & 0xFF,
            _ => 0, // write-only or not there
        }
    }

    fn drv_status(&self, t: Ns) -> u32 {
        let still = self.standstill(t);
        // The current drops to the hold setting TPOWERDOWN after the last step.
        let holding = self.last_step.is_none_or(|last| {
            clocks(t - last) >= STANDSTILL_CLOCKS + ((self.regs.tpowerdown as u64) << 18)
        });
        let setting = if holding {
            self.regs.ihold_irun & 0x1F
        } else {
            self.regs.ihold_irun >> 8 & 0x1F
        };
        let fault = match self.fault {
            Fault::Overtemperature => 0b11 | 0xF << 8, // otpw, ot, over 120/143/150/157 C
            Fault::OpenLoad => 0b11 << 6,              // ola, olb
            _ => 0,
        };
        (still as u32) << 31 | (self.stealthchop(t) as u32) << 30 | setting << 16 | fault
    }

    fn write(&mut self, t: Ns, register: u8, value: u32, w: &mut dyn World) {
        let r = &mut self.regs;
        r.ifcnt = r.ifcnt.wrapping_add(1);
        match register {
            GCONF => r.gconf = value & 0x3FF,
            GSTAT => {
                r.gstat &= !value; // a 1 clears that flag
                if self.fault == Fault::Overtemperature {
                    r.gstat |= 1 << 1;
                }
            }
            SLAVECONF => r.slaveconf = value,
            FACTORY_CONF => r.factory_conf = value,
            IHOLD_IRUN => r.ihold_irun = value,
            TPOWERDOWN => r.tpowerdown = value & 0xFF,
            TPWMTHRS => r.tpwmthrs = value & TSTEP_MAX,
            TCOOLTHRS => r.tcoolthrs = value & TSTEP_MAX,
            VACTUAL => r.vactual = value,
            SGTHRS => r.sgthrs = value & 0xFF,
            COOLCONF => r.coolconf = value,
            CHOPCONF => r.chopconf = value,
            PWMCONF => r.pwmconf = value,
            _ => {}
        }
        self.report_power(t, w);
    }

    fn on_request(&mut self, t: Ns, request: Option<Request>, w: &mut dyn World) {
        match request {
            Some(Request::Write {
                address,
                register,
                value,
            }) if address == self.address => self.write(t, register, value, w),
            Some(Request::Read { address, register }) if address == self.address => {
                let value = self.read(t, register, w);
                // SENDDELAY counts in steps of two bytes' worth: 8, 24, 40 ... bit times.
                let delay = ((self.regs.slaveconf >> 8 & 0xF) / 2 * 2 + 1) * 8;
                self.uart.reply(t, delay, register, value);
            }
            _ => {}
        }
    }
}

fn clocks(ns: Ns) -> u64 {
    (ns as u128 * CLOCK_HZ as u128 / 1_000_000_000) as u64
}

impl Device for Tmc2209 {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        let p = self.pins;
        let mut pins = vec![p.step, p.dir, p.enable, p.uart];
        pins.extend(p.diag);
        pins
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, w: &mut dyn World) {
        if pin == self.pins.step {
            // A line that nobody drives keeps its last level.
            let now = level(drive, self.step);
            if now != self.step {
                self.step = now;
                if now || self.both_edges() {
                    self.take_step(t, w);
                }
            }
        } else if pin == self.pins.dir {
            self.dir = level(drive, self.dir);
        } else if pin == self.pins.enable {
            // The board pulls ENN high, so the motors are off until the firmware takes the pin.
            self.enn = level(drive, true);
            self.report_power(t, w);
        } else if pin == self.pins.uart && self.fault != Fault::UartOpen {
            let request = self.uart.on_level(t, level(drive, true));
            self.on_request(t, request, w);
        }
    }

    fn read_pin(&mut self, t: Ns, pin: Pin, w: &mut dyn World) -> Option<bool> {
        if pin == self.pins.uart {
            // The driver board's own pull-up keeps the line high when the chip is quiet.
            return Some(self.fault == Fault::UartOpen || self.uart.level(t));
        }
        (Some(pin) == self.pins.diag).then(|| self.diag(t, w))
    }

    fn next_event(&self) -> Option<Ns> {
        self.uart.next_event()
    }

    fn on_event(&mut self, t: Ns, w: &mut dyn World) {
        let request = self.uart.on_event(t);
        self.on_request(t, request, w);
    }

    /// `{"fault": "none" | "uart_open" | "overtemperature" | "open_load"}` or
    /// `{"power_cycle": true}`, which puts every register back to its power-up value.
    fn control(&mut self, t: Ns, command: &str, w: &mut dyn World) -> Result<(), String> {
        let command: Value = serde_json::from_str(command).map_err(|e| e.to_string())?;
        if command["power_cycle"] == true {
            self.regs = Registers::power_up();
            self.uart = Uart::default();
        } else {
            self.fault = match command["fault"].as_str() {
                Some("none") => Fault::None,
                Some("uart_open") => Fault::UartOpen,
                Some("overtemperature") => Fault::Overtemperature,
                Some("open_load") => Fault::OpenLoad,
                _ => return Err(format!("{}: unknown command {command}", self.name)),
            };
            if self.fault == Fault::Overtemperature {
                self.regs.gstat |= 1 << 1; // drv_err
            }
        }
        self.report_power(t, w);
        Ok(())
    }

    fn status_json(&self) -> Option<String> {
        let fault = match self.fault {
            Fault::None => "none",
            Fault::UartOpen => "uart_open",
            Fault::Overtemperature => "overtemperature",
            Fault::OpenLoad => "open_load",
        };
        Some(
            json!({
                "enabled": self.enabled(),
                "run_amps": self.run_amps(),
                "hold_amps": self.hold_amps(),
                "microsteps": self.microsteps(),
                "both_edges": self.both_edges(),
                "phase": self.regs.mscnt,
                "steps": self.steps,
                "uart_writes": self.regs.ifcnt,
                "fault": fault,
            })
            .to_string(),
        )
    }
}

enum Request {
    Read {
        address: u8,
        register: u8,
    },
    Write {
        address: u8,
        register: u8,
        value: u32,
    },
}

/// Slowest and fastest bit times the chip accepts (9000 to 500,000 baud).
const BIT_NS: std::ops::RangeInclusive<u64> = 2_000..=112_000;
/// A new byte must start within this many bit times of the last one.
const BYTE_TIMEOUT_BITS: u64 = 63;
/// Quiet time needed after an error before the chip listens again.
const RECOVERY_BITS: u64 = 12;

/// The chip's end of the single-wire UART. It measures the bit time from the first byte's sync
/// pattern, then samples every bit in its middle, timed from each byte's own start bit.
struct Uart {
    line: bool,
    state: UartState,
    /// Four bit times, in nanoseconds. Kept as four to lose nothing to rounding.
    four_bits: u64,
    bytes: [u8; 8],
    count: usize,
    reply: Option<Reply>,
}

#[derive(Clone, Copy)]
enum UartState {
    Idle,
    /// In the first byte, collecting the edges of its start bit and `0101` sync pattern.
    Sync {
        edges: [Ns; 5],
        count: usize,
    },
    /// In a byte that began at `start`. `bit` is the next one to sample; 0 is the start bit.
    Byte {
        start: Ns,
        bit: u64,
        data: u16,
    },
    /// Between two bytes of one message. `start` is when the last byte began.
    Gap {
        start: Ns,
    },
    /// Ignoring everything until the line has been quiet for a while.
    Error {
        since: Ns,
    },
}

struct Reply {
    start: Ns,
    /// Start, data and stop bits, first bit lowest.
    bits: u128,
}

const REPLY_BITS: u64 = 80;

impl Default for Uart {
    fn default() -> Self {
        Uart {
            line: true,
            state: UartState::Idle,
            four_bits: 100_000,
            bytes: [0; 8],
            count: 0,
            reply: None,
        }
    }
}

impl Uart {
    /// When the middle of a bit passes.
    fn sample_time(&self, start: Ns, bit: u64) -> Ns {
        start + (2 * bit + 1) * self.four_bits / 8
    }

    fn on_level(&mut self, t: Ns, line: bool) -> Option<Request> {
        let request = self.sample_until(t);
        if line == self.line {
            return request;
        }
        self.line = line;
        if let Some(reply) = &self.reply {
            // The chip doesn't listen while it talks.
            if t < reply.start + REPLY_BITS * self.four_bits / 4 {
                return request;
            }
            self.reply = None;
        }
        self.state = match self.state {
            UartState::Idle if !line => {
                self.count = 0;
                UartState::Sync {
                    edges: [t, 0, 0, 0, 0],
                    count: 1,
                }
            }
            UartState::Sync {
                mut edges,
                mut count,
            } => {
                edges[count] = t;
                count += 1;
                if count < edges.len() {
                    UartState::Sync { edges, count }
                } else {
                    self.finish_sync(edges)
                }
            }
            UartState::Gap { start } if !line => {
                if t - start > BYTE_TIMEOUT_BITS * self.four_bits / 4 {
                    UartState::Error { since: t }
                } else {
                    UartState::Byte {
                        start: t,
                        bit: 0,
                        data: 0,
                    }
                }
            }
            UartState::Error { since } => {
                if !line && t - since >= RECOVERY_BITS * self.four_bits / 4 {
                    self.count = 0;
                    UartState::Sync {
                        edges: [t, 0, 0, 0, 0],
                        count: 1,
                    }
                } else {
                    UartState::Error { since: t }
                }
            }
            other => other,
        };
        request
    }

    /// The fifth edge ends the start bit and `101`; it opens the sync pattern's last 0.
    fn finish_sync(&mut self, edges: [Ns; 5]) -> UartState {
        let four_bits = edges[4] - edges[0];
        let even = edges
            .windows(2)
            .all(|e| (four_bits / 8..=four_bits * 3 / 8).contains(&(e[1] - e[0])));
        if !even || !BIT_NS.contains(&(four_bits / 4)) {
            return UartState::Error { since: edges[4] };
        }
        self.four_bits = four_bits;
        // Start bit and the first three data bits (1, 0, 1) are known. Sampling goes on from the
        // fourth data bit.
        UartState::Byte {
            start: edges[0],
            bit: 4,
            data: 0b1010,
        }
    }

    /// Takes every sample that falls before `t` from the line's present level.
    fn sample_until(&mut self, t: Ns) -> Option<Request> {
        while let UartState::Byte { start, bit, data } = self.state {
            let at = self.sample_time(start, bit);
            if at > t {
                return None;
            }
            let data = data | (self.line as u16) << bit;
            if bit < 9 {
                self.state = UartState::Byte {
                    start,
                    bit: bit + 1,
                    data,
                };
                continue;
            }
            // The start bit must be low and the stop bit high.
            if data & 0x201 != 0x200 {
                self.state = UartState::Error { since: at };
                return None;
            }
            self.bytes[self.count] = (data >> 1) as u8;
            self.count += 1;
            let is_write = self.count > 2 && self.bytes[2] & 0x80 != 0;
            let length = if is_write { 8 } else { 4 };
            if self.count < length {
                self.state = UartState::Gap { start };
                return None;
            }
            return self.finish_message(at, length);
        }
        None
    }

    fn finish_message(&mut self, t: Ns, length: usize) -> Option<Request> {
        let b = self.bytes;
        if b[0] & 0xF != 0x5 || crc8(&b[..length - 1]) != b[length - 1] {
            self.state = UartState::Error { since: t };
            return None;
        }
        self.state = UartState::Idle;
        let (address, register) = (b[1], b[2] & 0x7F);
        Some(if length == 4 {
            Request::Read { address, register }
        } else {
            Request::Write {
                address,
                register,
                value: u32::from_be_bytes([b[3], b[4], b[5], b[6]]),
            }
        })
    }

    /// `t` is the middle of the request's last stop bit.
    fn reply(&mut self, t: Ns, delay_bits: u32, register: u8, value: u32) {
        let mut bytes = [0x05, 0xFF, register, 0, 0, 0, 0, 0];
        bytes[3..7].copy_from_slice(&value.to_be_bytes());
        bytes[7] = crc8(&bytes[..7]);
        let bits = bytes.iter().rev().fold(0, |bits: u128, &byte| {
            bits << 10 | (byte as u128) << 1 | 0x200
        });
        self.reply = Some(Reply {
            start: t + delay_bits as u64 * self.four_bits / 4,
            bits,
        });
    }

    /// Level the chip puts on the line, or the pull-up's.
    fn level(&self, t: Ns) -> bool {
        match &self.reply {
            Some(reply) if t >= reply.start => {
                let bit = (t - reply.start) * 4 / self.four_bits;
                bit >= REPLY_BITS || reply.bits >> bit & 1 != 0
            }
            _ => true,
        }
    }

    /// The last bits of a byte can match the idle line, so its end needs a wake-up.
    fn next_event(&self) -> Option<Ns> {
        match self.state {
            UartState::Byte { start, .. } => Some(self.sample_time(start, 9)),
            _ => None,
        }
    }

    fn on_event(&mut self, t: Ns) -> Option<Request> {
        self.sample_until(t)
    }
}

/// CRC-8 with polynomial 0x07, each byte lowest bit first.
fn crc8(bytes: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &byte in bytes {
        for bit in 0..8 {
            let feedback = crc >> 7 ^ (byte >> bit & 1);
            crc = (crc << 1) ^ (feedback * 0x07);
        }
    }
    crc
}
