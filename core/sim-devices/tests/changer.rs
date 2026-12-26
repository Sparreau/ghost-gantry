//! The two sensors only a filament changer has.

mod common;

use common::{pin, TestWorld};
use sim_devices::{build_device, Pins};
use sim_types::{Device, Drive, Ns, Pin, Pull};

const LOW: Drive = Drive::Low;
const HIGH: Drive = Drive::Input(Pull::Up);

/// Klipper 0.14's `src/i2c_software.c`, line by line, at 100 kHz.
struct Master {
    device: Box<dyn Device>,
    w: TestWorld,
    t: Ns,
    scl: Pin,
    sda: Pin,
    data: bool,
}

impl Master {
    fn wait(&mut self) {
        self.t += 5_000;
    }
    fn scl(&mut self, d: Drive) {
        self.device.on_pin(self.t, self.scl, d, &mut self.w);
    }
    fn sda(&mut self, d: Drive) {
        self.data = d != LOW;
        self.device.on_pin(self.t, self.sda, d, &mut self.w);
    }
    fn read(&mut self) -> bool {
        self.data && self.device.read_pin(self.t, self.sda, &mut self.w).unwrap_or(true)
    }
    /// Returns whether the sensor took the byte.
    fn send(&mut self, mut b: u8, mut state: u8) -> bool {
        for _ in 0..8 {
            if b & 0x80 != 0 {
                if state != 1 {
                    self.sda(HIGH);
                }
                state = 1;
            } else {
                if state > 0 {
                    self.sda(LOW);
                }
                state = 0;
            }
            b <<= 1;
            self.wait();
            self.scl(HIGH);
            self.wait();
            self.scl(LOW);
        }
        if state == 0 {
            self.sda(HIGH);
        }
        self.wait();
        self.scl(HIGH);
        let nack = self.read();
        self.wait();
        self.scl(LOW);
        !nack
    }
    fn start(&mut self, address: u8) -> bool {
        self.wait();
        self.sda(HIGH);
        self.scl(HIGH);
        self.wait();
        self.sda(LOW);
        self.wait();
        self.scl(LOW);
        self.send(address, 0)
    }
    fn stop(&mut self) {
        self.sda(LOW);
        self.wait();
        self.scl(HIGH);
        self.wait();
        self.sda(HIGH);
    }
    fn write(&mut self, address: u8, bytes: &[u8]) -> bool {
        let ok = self.start(address << 1) && bytes.iter().all(|b| self.send(*b, 1));
        self.stop();
        ok
    }
    fn read_bytes(&mut self, address: u8, n: usize) -> Option<Vec<u8>> {
        if !self.start((address << 1) | 1) {
            self.stop();
            return None;
        }
        let mut all = Vec::new();
        for left in (0..n).rev() {
            self.sda(HIGH);
            let mut b = 0;
            for _ in 0..8 {
                self.wait();
                self.scl(HIGH);
                self.wait();
                b = (b << 1) | self.read() as u8;
                self.scl(LOW);
            }
            if left > 0 {
                self.sda(LOW);
            }
            self.wait();
            self.scl(HIGH);
            self.wait();
            self.scl(LOW);
            all.push(b);
        }
        self.stop();
        Some(all)
    }
}

fn aht20() -> Master {
    let (scl, sda) = (pin("PB10"), pin("PB11"));
    let pins = Pins::from([("scl".into(), scl), ("sda".into(), sda)]);
    let params = serde_json::json!({"sensor": 0, "humidity": 15.0});
    let device = build_device("aht20", "box", &pins, params.as_object().unwrap()).unwrap();
    let mut w = TestWorld::default();
    w.celsius = 24.5;
    Master { device, w, t: 1000, scl, sda, data: true }
}

#[test]
fn klipper_reads_the_box_humidity() {
    let mut m = aht20();
    assert!(m.write(0x38, &[0xBE, 0x08, 0x00]));
    m.t += 100_000_000;
    assert!(m.write(0x38, &[0xAC, 0x33, 0x00]));
    let early = m.read_bytes(0x38, 6).unwrap();
    assert_eq!(early[0] & 0x80, 0x80, "still measuring");
    m.t += 110_000_000;
    // Decoded as in klippy/extras/aht10.py.
    let d = m.read_bytes(0x38, 6).unwrap();
    assert_eq!(d[0] & 0x88, 0x08, "calibrated, not busy");
    let d: Vec<u32> = d.into_iter().map(u32::from).collect();
    let celsius = (((d[3] & 0x0F) << 16) | (d[4] << 8) | d[5]) as f64 * 200.0 / 1048576.0 - 50.0;
    let humidity = (((d[1] << 16) | (d[2] << 8) | d[3]) >> 4) as f64 * 100.0 / 1048576.0;
    assert!((celsius - 24.5).abs() < 0.001, "{celsius}");
    assert!((humidity - 15.0).abs() < 0.001, "{humidity}");
}

#[test]
fn it_answers_only_to_its_own_address_and_only_when_plugged_in() {
    let mut m = aht20();
    assert!(!m.write(0x76, &[0xD0]));
    assert!(m.write(0x38, &[0xBA]));
    m.device.control(m.t, r#"{"fault": "open"}"#, &mut m.w).unwrap();
    assert!(!m.write(0x38, &[0xBA]));
    assert_eq!(m.read_bytes(0x38, 6), None);
    m.device.control(m.t, r#"{"fault": "none"}"#, &mut m.w).unwrap();
    assert!(m.read_bytes(0x38, 6).is_some());
}

#[test]
fn a_slider_reads_between_its_two_ends() {
    let adc = pin("PA3");
    let pins = Pins::from([("adc".into(), adc)]);
    let params = serde_json::json!({"reading": 0, "at_zero": 0.1, "at_one": 0.9});
    let mut d = build_device("slider", "buffer", &pins, params.as_object().unwrap()).unwrap();
    // The test world has no readings of its own, so they come as temperatures.
    let mut w = TestWorld::default();
    w.celsius = 0.25;
    assert!((d.read_adc(1, adc, &mut w).unwrap() - 0.3).abs() < 1e-6);
    d.control(2, r#"{"stuck": true}"#, &mut w).unwrap();
    w.celsius = 1.0;
    assert!((d.read_adc(3, adc, &mut w).unwrap() - 0.3).abs() < 1e-6);
    d.control(4, r#"{"stuck": false}"#, &mut w).unwrap();
    assert!((d.read_adc(5, adc, &mut w).unwrap() - 0.9).abs() < 1e-6);
}
