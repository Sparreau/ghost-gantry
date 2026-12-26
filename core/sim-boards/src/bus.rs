//! The wires: which devices are on which pins, what drives each pin, and the devices' events.

use sim_types::{BoardId, Device, Drive, Ns, Pin, Pull, World};

const PINS_PER_BOARD: usize = 256;

#[derive(Clone)]
struct Wire {
    drive: Drive,
    /// Whether the firmware has set this pin's level, or its PWM, since it started.
    driven: bool,
    pwm: bool,
    devices: Vec<u16>,
}

pub struct Bus {
    devices: Vec<Box<dyn Device>>,
    world: Box<dyn World + Send>,
    wires: Vec<Wire>,
    events: Vec<Ns>,
    earliest: Ns,
    now: Ns,
}

fn index(pin: Pin) -> usize {
    pin.board.0 as usize * PINS_PER_BOARD + pin.port as usize * 16 + pin.num as usize
}

/// Klipper's pin number to ours.
pub fn pin(board: BoardId, number: u32) -> Pin {
    Pin { board, port: (number / 16) as u8, num: (number % 16) as u8 }
}

impl Bus {
    pub fn new(boards: usize, devices: Vec<Box<dyn Device>>, world: Box<dyn World + Send>) -> Bus {
        let blank = Wire { drive: Drive::Input(Pull::None), driven: false, pwm: false, devices: Vec::new() };
        let mut wires = vec![blank; boards * PINS_PER_BOARD];
        for (i, d) in devices.iter().enumerate() {
            for p in d.pins() {
                assert!((p.board.0 as usize) < boards, "{}: no board for {p:?}", d.name());
                wires[index(p)].devices.push(i as u16);
            }
        }
        let events: Vec<Ns> =
            devices.iter().map(|d| d.next_event().unwrap_or(Ns::MAX)).collect();
        let earliest = events.iter().copied().min().unwrap_or(Ns::MAX);
        Bus { devices, world, wires, events, earliest, now: 0 }
    }

    /// When the next device event is due, or `Ns::MAX`.
    pub fn earliest_event(&self) -> Ns {
        self.earliest
    }

    pub fn world(&mut self) -> &mut dyn World {
        &mut *self.world
    }

    pub fn devices(&self) -> impl Iterator<Item = &dyn Device> {
        self.devices.iter().map(|d| &**d as &dyn Device)
    }

    /// Something other than a pin changes a device: a test, or a click in the workshop.
    pub fn with_device<R>(
        &mut self,
        t: Ns,
        name: &str,
        f: impl FnOnce(&mut dyn Device, Ns, &mut dyn World) -> R,
    ) -> Option<R> {
        let i = self.devices.iter().position(|d| d.name() == name)?;
        self.tick(t);
        let r = f(&mut *self.devices[i], t, &mut *self.world);
        self.refresh(i);
        Some(r)
    }

    fn tick(&mut self, t: Ns) {
        // This is the promise everything else rests on, so it's always checked
        assert!(t >= self.now, "time went backwards: {t} after {}", self.now);
        self.now = t;
    }

    fn refresh(&mut self, device: usize) {
        let t = self.devices[device].next_event().unwrap_or(Ns::MAX);
        let old = std::mem::replace(&mut self.events[device], t);
        if t < self.earliest {
            self.earliest = t;
        } else if old == self.earliest && t != old {
            self.earliest = self.events.iter().copied().min().unwrap_or(Ns::MAX);
        }
    }

    pub fn run_earliest_event(&mut self, t: Ns) {
        self.tick(t);
        let i = self.events.iter().position(|&e| e == self.earliest).expect("an event is due");
        self.devices[i].on_event(t, &mut *self.world);
        self.refresh(i);
    }

    pub fn drive(&mut self, t: Ns, pin: Pin, drive: Drive) {
        self.tick(t);
        let at = index(pin);
        self.wires[at].drive = drive;
        self.wires[at].driven = true;
        for k in 0..self.wires[at].devices.len() {
            let i = self.wires[at].devices[k] as usize;
            self.devices[i].on_pin(t, pin, drive, &mut *self.world);
            self.refresh(i);
        }
    }

    pub fn pwm(&mut self, t: Ns, pin: Pin, duty: f32) {
        self.tick(t);
        let at = index(pin);
        self.wires[at].pwm = true;
        for k in 0..self.wires[at].devices.len() {
            let i = self.wires[at].devices[k] as usize;
            self.devices[i].on_pwm(t, pin, duty, &mut *self.world);
            self.refresh(i);
        }
    }

    pub fn read(&mut self, t: Ns, pin: Pin) -> bool {
        self.tick(t);
        let at = index(pin);
        let mut level = None;
        for k in 0..self.wires[at].devices.len() {
            let i = self.wires[at].devices[k] as usize;
            if let Some(v) = self.devices[i].read_pin(t, pin, &mut *self.world) {
                // Several devices on one wire: low wins
                level = Some(level.unwrap_or(true) && v);
            }
            self.refresh(i);
        }
        match (self.wires[at].drive, level) {
            (Drive::Low, _) => false,
            (Drive::High, _) => true,
            (_, Some(level)) => level,
            (Drive::Input(pull), None) => pull == Pull::Up,
        }
    }

    /// 0 to 1, or `None` if nothing is connected.
    pub fn adc(&mut self, t: Ns, pin: Pin) -> Option<f32> {
        self.tick(t);
        let at = index(pin);
        for k in 0..self.wires[at].devices.len() {
            let i = self.wires[at].devices[k] as usize;
            let v = self.devices[i].read_adc(t, pin, &mut *self.world);
            self.refresh(i);
            if let Some(v) = v {
                return Some(v.clamp(0.0, 1.0));
            }
        }
        None
    }

    /// The board restarted: every pin it had set up floats again.
    pub fn release_board(&mut self, t: Ns, board: BoardId) {
        for n in 0..PINS_PER_BOARD as u32 {
            let p = pin(board, n);
            if self.wires[index(p)].pwm {
                self.pwm(t, p, 0.0);
            }
            if self.wires[index(p)].pwm || self.wires[index(p)].driven {
                self.drive(t, p, Drive::Input(Pull::None));
            }
            self.wires[index(p)].pwm = false;
            self.wires[index(p)].driven = false;
        }
    }
}
