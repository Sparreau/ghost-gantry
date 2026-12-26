//! Klipper's firmware code that drives these devices, ported line by line from C at commit
//! 9318901f1. The names are Klipper's. Klipper is Copyright (C) Kevin O'Connor and others, under
//! the GNU GPLv3.

use super::Bench;
use sim_types::{ns_to_ticks, ticks_to_ns, Device, Drive, Ns, Pin, Pull};

impl<D: Device + ?Sized> Bench<D> {
    /// `timer_read_time`, without the wrap at 32 bits.
    pub fn ticks(&self) -> u64 {
        ns_to_ticks(self.t, self.hz)
    }

    /// Run until a timer's `waketime`, plus the delay before its interrupt gets going.
    fn wake(&mut self, waketime: u64, latency: u64) {
        let t = ticks_to_ns(waketime + latency, self.hz);
        self.advance_to(t.max(self.t));
    }

    /// Time a few instructions take.
    pub fn spend(&mut self, ticks: u64) {
        let t = ticks_to_ns(self.ticks() + ticks, self.hz);
        self.advance_to(t);
    }
}

/// `src/tmcuart.c`, one wire for both directions.
pub struct TmcUart {
    pub pin: Pin,
    pub cfg_bit_time: u64,
    /// Interrupt delay for each event, in ticks: a value from 0 up to this, varying.
    pub jitter: u64,
    seed: u64,
}

impl TmcUart {
    pub fn config<D: Device + ?Sized>(b: &mut Bench<D>, pin: Pin) -> Self {
        // Klipper gives no pull-up for `uart_pin: PC4`.
        b.drive(pin, Drive::Input(Pull::None));
        b.drive(pin, Drive::High);
        let cfg_bit_time = b.hz / 40_000;
        TmcUart {
            pin,
            cfg_bit_time,
            jitter: 0,
            seed: 1,
        }
    }

    fn latency(&mut self) -> u64 {
        self.seed = self.seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        (self.seed >> 33) % (self.jitter + 1)
    }

    /// `command_tmcuart_send` and the events it sets off. Returns `tmcuart_response`'s data.
    pub fn send<D: Device + ?Sized>(
        &mut self,
        b: &mut Bench<D>,
        write: &[u8],
        read_len: usize,
    ) -> Vec<u8> {
        let mut data = [0u8; 10];
        data[..write.len()].copy_from_slice(write);
        let (write_count, read_count) = (write.len() * 8, read_len * 8);
        let mut line_high = true;
        let mut pos = 0;
        let mut bit_time = self.cfg_bit_time;
        let mut waketime = b.ticks() + b.hz / 5000; // 200 us

        if data[0] & 0x3f == 0x2a {
            // tmcuart_send_sync_event
            loop {
                b.wake(waketime, self.latency());
                b.toggle(self.pin);
                b.spend(8);
                let cur = b.ticks();
                line_high = !line_high;
                pos += 1;
                if pos == 1 {
                    bit_time = cur - waketime;
                } else if pos >= 5 {
                    let (offset, start_offset) = (cur - waketime, bit_time);
                    let diff = offset as i64 - start_offset as i64;
                    let rounded = (diff + 2).div_euclid(4); // DIV_ROUND_CLOSEST(diff, 4)
                    bit_time = (self.cfg_bit_time as i64 + rounded) as u64;
                    waketime = (waketime as i64 + diff + bit_time as i64) as u64;
                    break;
                }
                waketime += self.cfg_bit_time;
            }
        }
        // tmcuart_send_event
        'send: loop {
            b.wake(waketime, self.latency());
            b.toggle(self.pin);
            line_high = !line_high;
            let mut next = bit_time;
            loop {
                pos += 1;
                if pos >= write_count {
                    waketime += next;
                    break 'send;
                }
                let bit = data[pos >> 3] >> (pos & 7) & 1 != 0;
                if bit != line_high {
                    break;
                }
                next += bit_time;
            }
            waketime += next;
        }
        // tmcuart_send_finish_event
        b.wake(waketime, self.latency());
        let mut read = vec![];
        if read_count > 0 {
            b.drive(self.pin, Drive::Input(Pull::None));
            waketime += bit_time * 4;
            let mut pos = 0;
            let mut read_sync = false;
            // tmcuart_read_sync_event
            let synced = loop {
                b.wake(waketime, self.latency());
                let v = b.read(self.pin);
                if v {
                    read_sync = true;
                } else if read_sync {
                    break true;
                }
                pos += 1;
                if pos > 64 {
                    break false; // timeout: an empty response
                }
                waketime += bit_time;
            };
            if synced {
                // tmcuart_read_event
                read = vec![0; read_len];
                for pos in 0..read_count {
                    if pos > 0 {
                        waketime += bit_time;
                        b.wake(waketime, self.latency());
                    }
                    read[pos >> 3] |= (b.read(self.pin) as u8) << (pos & 7);
                }
            }
        }
        // tmcuart_reset_line
        b.drive(self.pin, Drive::High);
        read
    }
}

/// `src/spi_software.c` and `spidev_transfer` from `src/spicmds.c`.
pub struct SoftSpi {
    pub cs: Pin,
    pub sclk: Pin,
    pub mosi: Pin,
    pub miso: Pin,
    pub mode: u8,
}

impl SoftSpi {
    pub fn config<D: Device + ?Sized>(self, b: &mut Bench<D>) -> Self {
        b.drive(self.cs, Drive::High);
        b.drive(self.miso, Drive::Input(Pull::Up));
        b.drive(self.mosi, Drive::Low);
        b.drive(self.sclk, Drive::Low);
        self
    }

    pub fn transfer<D: Device + ?Sized>(&self, b: &mut Bench<D>, data: &[u8]) -> Vec<u8> {
        b.write(self.sclk, self.mode & 0x02 != 0);
        b.spend(4);
        b.write(self.cs, false);
        let mut received = vec![];
        for &byte in data {
            let mut outbuf = byte;
            let mut inbuf = 0u8;
            for _ in 0..8 {
                if self.mode & 0x01 != 0 {
                    b.spend(4);
                    b.toggle(self.sclk);
                    b.write(self.mosi, outbuf & 0x80 != 0);
                    outbuf <<= 1;
                    b.spend(4);
                    b.toggle(self.sclk);
                    inbuf <<= 1;
                    inbuf |= b.read(self.miso) as u8;
                } else {
                    b.write(self.mosi, outbuf & 0x80 != 0);
                    outbuf <<= 1;
                    b.spend(4);
                    b.toggle(self.sclk);
                    inbuf <<= 1;
                    inbuf |= b.read(self.miso) as u8;
                    b.spend(4);
                    b.toggle(self.sclk);
                }
            }
            received.push(inbuf);
        }
        b.spend(4);
        b.write(self.cs, true);
        received
    }
}

/// `src/stepper.c`: `(interval, count, add, dir)` for each queued move.
pub struct Stepper {
    pub step_pin: Pin,
    pub dir_pin: Pin,
    /// Step on both edges, as Klipper picks for a TMC driver on STM32.
    pub both_edges: bool,
    /// What `stepper_get_position` would report.
    pub position: i64,
}

impl Stepper {
    pub fn config<D: Device + ?Sized>(
        b: &mut Bench<D>,
        step_pin: Pin,
        dir_pin: Pin,
        both: bool,
    ) -> Self {
        b.drive(step_pin, Drive::Low);
        b.drive(dir_pin, Drive::Low);
        Stepper {
            step_pin,
            dir_pin,
            both_edges: both,
            position: 0,
        }
    }

    pub fn run<D: Device + ?Sized>(&mut self, b: &mut Bench<D>, moves: &[(u64, u32, i64, bool)]) {
        let step_pulse_ticks = b.hz / 10_000_000; // 100 ns
        let mut last_dir = b.drives.get(&self.dir_pin) == Some(&Drive::High);
        let mut next_step_time = b.ticks() + 1000;
        for &(interval, count, add, dir) in moves {
            // stepper_load_next
            next_step_time += interval;
            let mut interval = interval as i64 + add;
            if dir != last_dir {
                last_dir = dir;
                b.toggle(self.dir_pin);
            }
            for i in 0..count {
                b.wake(next_step_time, 0);
                b.toggle(self.step_pin); // stepper_event_edge, or the step in stepper_event_full
                if !self.both_edges {
                    b.spend(step_pulse_ticks);
                    b.toggle(self.step_pin);
                }
                if i + 1 < count {
                    next_step_time = (next_step_time as i64 + interval) as u64;
                    interval += add;
                }
            }
            self.position += if dir { count as i64 } else { -(count as i64) };
        }
    }
}

/// Software PWM from `src/gpiocmds.c`: `(on_ticks, how long to keep it up)` for each setting.
pub fn digital_out<D: Device + ?Sized>(
    b: &mut Bench<D>,
    pin: Pin,
    cycle_time: u64,
    moves: &[(u64, u64)],
) {
    let mut waketime = b.ticks() + 1000;
    for &(on_duration, length) in moves {
        // digital_load_event
        b.wake(waketime, 0);
        b.write(pin, on_duration > 0);
        let end_time = waketime + length;
        if on_duration > 0 && on_duration < cycle_time {
            // digital_toggle_event
            let mut on = true;
            waketime += on_duration;
            while waketime < end_time {
                b.wake(waketime, 0);
                b.toggle(pin);
                on = !on;
                waketime += if on {
                    on_duration
                } else {
                    cycle_time - on_duration
                };
            }
        }
        waketime = end_time;
    }
    b.wake(waketime, 0);
}

/// `send_data` from `src/neopixel.c`. `loop_ticks` is how far the clock moves each time a waiting
/// loop reads it. Returns false where Klipper reports a failed update.
pub fn neopixel_send<D: Device + ?Sized>(
    b: &mut Bench<D>,
    pin: Pin,
    data: &[u8],
    loop_ticks: u64,
    interrupt: impl Fn(usize) -> Ns,
) -> bool {
    let ticks = |ns: u64| ns * b.hz / 1_000_000_000;
    let (long, short, bit_min) = (ticks(650), ticks(200), ticks(1250));
    let bit_max_ticks = b.hz / 250_000; // 4 us
    let delay = |b: &mut Bench<D>, start: u64, ticks: u64| loop {
        b.spend(loop_ticks);
        if b.ticks() - start >= ticks {
            break;
        }
    };
    b.advance(50_000); // reset_min_ticks since the last request
    let mut last_start = b.ticks();
    for (index, &byte) in data.iter().enumerate() {
        b.advance(interrupt(index));
        for bit in (0..8).rev() {
            let one = byte >> bit & 1 != 0;
            delay(b, last_start, bit_min);
            let start = b.ticks();
            b.toggle(pin);
            if one {
                if start - last_start >= bit_max_ticks {
                    b.write(pin, false);
                    return false;
                }
                last_start = start;
                delay(b, start, long);
                b.toggle(pin);
                let now = b.ticks();
                delay(b, now, short);
            } else {
                delay(b, start, short);
                b.toggle(pin);
                if start - last_start >= bit_max_ticks {
                    b.write(pin, false);
                    return false;
                }
                last_start = start;
            }
        }
    }
    true
}

/// `buttons_event` from `src/buttons.c`: polls every 2 ms and reports a state seen twice.
pub struct Buttons {
    pins: Vec<Pin>,
    invert: u8,
    pressed: u8,
    last_pressed: u8,
}

impl Buttons {
    /// `(pin, inverted)`, all with the pull-up on, as `^` in the config asks for.
    pub fn config<D: Device + ?Sized>(b: &mut Bench<D>, pins: &[(Pin, bool)]) -> Self {
        let mut invert = 0;
        for (i, &(pin, inverted)) in pins.iter().enumerate() {
            b.drive(pin, Drive::Input(Pull::Up));
            invert |= (inverted as u8) << i;
        }
        Buttons {
            pins: pins.iter().map(|p| p.0).collect(),
            invert,
            pressed: invert,
            last_pressed: invert,
        }
    }

    /// Polls for `ns` and returns each new state, with inverted pins put right.
    pub fn run<D: Device + ?Sized>(&mut self, b: &mut Bench<D>, ns: Ns) -> Vec<u8> {
        let end = b.t + ns;
        let mut reports = vec![];
        while b.t + 2_000_000 <= end {
            b.advance(2_000_000);
            let mut status = 0;
            for (i, &pin) in self.pins.iter().enumerate() {
                status |= (b.read(pin) as u8) << i;
            }
            let diff = status ^ self.pressed;
            if diff != 0 {
                let debounced = !(status ^ self.last_pressed);
                if diff & debounced != 0 {
                    self.pressed = (self.pressed & !debounced) | (status & debounced);
                    reports.push(self.pressed ^ self.invert);
                }
            }
            self.last_pressed = status;
        }
        reports
    }
}

/// `counter_event` from `src/pulse_counter.c`, and the speed `fan.py` works out from it.
pub fn tachometer_rpm<D: Device + ?Sized>(b: &mut Bench<D>, pin: Pin, ppr: f64) -> f64 {
    b.drive(pin, Drive::Input(Pull::None));
    let (mut count, mut last_count_time) = (0u64, 0);
    let mut sample = |b: &mut Bench<D>, ns: Ns| {
        let end = b.t + ns;
        while b.t < end {
            b.advance(1_500_000); // tachometer_poll_interval
            let value = b.read(pin) as u64;
            if count & 1 != value {
                count += 1;
                last_count_time = b.t;
            }
        }
        (count, last_count_time)
    };
    let (first, first_time) = sample(b, 1_000_000_000);
    let (second, second_time) = sample(b, 1_000_000_000);
    if second_time == first_time {
        return 0.0;
    }
    let freq = (second - first) as f64 / ((second_time - first_time) as f64 * 1e-9);
    freq * 30.0 / ppr
}
