mod common;

use common::klipper::{Stepper, TmcUart};
use common::{pin, unhex, vectors, Bench};
use sim_devices::{Tmc2209, Tmc2209Pins};
use sim_types::{Drive, Pin, Pull};

const OCTOPUS: u64 = 180_000_000;
const EBB: u64 = 64_000_000;

fn pins() -> Tmc2209Pins {
    // A stepper_x, with a DIAG pin added.
    Tmc2209Pins {
        step: pin("PF13"),
        dir: pin("PF12"),
        enable: pin("PF14"),
        uart: pin("PC4"),
        diag: Some(pin("PG6")),
    }
}

fn bench(hz: u64, address: u8) -> (Bench<Tmc2209>, TmcUart) {
    let mut b = Bench::new(Tmc2209::new("x", pins(), 0, address, 0.110), hz);
    b.advance(1_000_000);
    let uart = TmcUart::config(&mut b, pins().uart);
    (b, uart)
}

/// The host side: `reg_read` and `reg_write` from Klipper's `tmc_uart.py`.
struct Host {
    uart: TmcUart,
    address: u8,
}

fn crc8(data: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &byte in data {
        let mut b = byte;
        for _ in 0..8 {
            crc = if (crc >> 7) ^ (b & 1) != 0 {
                crc << 1 ^ 0x07
            } else {
                crc << 1
            };
            b >>= 1;
        }
    }
    crc
}

fn add_serial_bits(data: &[u8]) -> Vec<u8> {
    let (mut out, mut pos) = (0u128, 0);
    for &d in data {
        out |= ((d as u128) << 1 | 0x200) << pos;
        pos += 10;
    }
    (0..(pos + 7) / 8).map(|i| (out >> (i * 8)) as u8).collect()
}

fn encode(head: &[u8], value: Option<u32>) -> Vec<u8> {
    let mut message = head.to_vec();
    if let Some(value) = value {
        message.extend(value.to_be_bytes());
    }
    message.push(crc8(&message));
    add_serial_bits(&message)
}

impl Host {
    fn read(&mut self, b: &mut Bench<Tmc2209>, register: u8) -> Option<u32> {
        let data = self
            .uart
            .send(b, &encode(&[0xF5, self.address, register], None), 10);
        if data.len() != 10 {
            return None;
        }
        let bits = data.iter().rev().fold(0u128, |v, &d| v << 8 | d as u128);
        let value = [31, 41, 51, 61]
            .iter()
            .fold(0u32, |v, &at| v << 8 | (bits >> at) as u32 & 0xFF);
        (data == encode(&[0x05, 0xFF, register], Some(value))).then_some(value)
    }

    /// Writes and checks IFCNT went up by one, as `set_register` does.
    fn write(&mut self, b: &mut Bench<Tmc2209>, register: u8, value: u32) -> bool {
        let before = self.read(b, 0x02).expect("IFCNT");
        self.uart.send(
            b,
            &encode(&[0xF5, self.address, register | 0x80], Some(value)),
            0,
        );
        self.read(b, 0x02).expect("IFCNT") == (before + 1) & 0xFF
    }
}

fn host(hz: u64) -> (Bench<Tmc2209>, Host) {
    let (b, uart) = bench(hz, 0);
    (b, Host { uart, address: 0 })
}

/// Writes the registers Klipper sends for one driver.
fn init(b: &mut Bench<Tmc2209>, host: &mut Host, driver: &str) -> serde_json::Value {
    let driver = vectors()["tmc"]["drivers"][driver].clone();
    for register in driver["registers"].as_array().unwrap() {
        let address = register[1].as_u64().unwrap() as u8;
        let value = register[2].as_u64().unwrap() as u32;
        assert!(host.write(b, address, value), "write {register}");
    }
    driver
}

#[test]
fn our_message_port_matches_klippers() {
    for m in vectors()["tmc"]["messages"].as_array().unwrap() {
        let address = m["address"].as_u64().unwrap() as u8;
        let register = m["register"].as_u64().unwrap() as u8;
        let value = m["value"].as_u64().unwrap() as u32;
        assert_eq!(
            encode(&[0xF5, address, register | 0x80], Some(value)),
            unhex(&m["write"])
        );
        assert_eq!(encode(&[0xF5, address, register], None), unhex(&m["read"]));
    }
}

#[test]
fn klippers_messages_write_registers_and_read_them_back() {
    for hz in [OCTOPUS, EBB] {
        for address in [0, 3] {
            let (mut b, mut uart) = bench(hz, address);
            for m in vectors()["tmc"]["messages"].as_array().unwrap() {
                if m["address"] != address || m["register"] == 0x10 {
                    continue; // IHOLD_IRUN can only be written
                }
                assert!(uart.send(&mut b, &unhex(&m["write"]), 0).is_empty());
                assert_eq!(
                    uart.send(&mut b, &unhex(&m["read"]), 10),
                    unhex(&m["reply"])
                );
            }
        }
    }
}

#[test]
fn a_driver_ignores_other_addresses() {
    let (mut b, uart) = bench(OCTOPUS, 1);
    let mut host = Host { uart, address: 0 };
    assert_eq!(host.read(&mut b, 0x06), None);
    host.address = 1;
    let ioin = host.read(&mut b, 0x06).unwrap();
    assert_eq!(ioin >> 24, 0x21);
    assert_eq!(ioin >> 2 & 3, 1, "MS1 high, MS2 low");
}

#[test]
fn the_uart_works_with_late_interrupts() {
    for hz in [OCTOPUS, EBB] {
        let (mut b, mut host) = host(hz);
        // Up to 4 us late on a 25 us bit.
        host.uart.jitter = hz / 250_000;
        for i in 0..200u32 {
            assert!(host.write(&mut b, 0x70, i.wrapping_mul(0x9E37_79B9)));
            assert_eq!(host.read(&mut b, 0x70), Some(i.wrapping_mul(0x9E37_79B9)));
        }
    }
}

#[test]
fn a_bad_checksum_is_ignored_and_the_next_message_works() {
    let (mut b, mut host) = host(OCTOPUS);
    let mut message = encode(&[0xF5, 0, 0x70 | 0x80], Some(1234));
    message[9] ^= 0x04;
    let before = host.read(&mut b, 0x02);
    host.uart.send(&mut b, &message, 0);
    b.advance(1_000_000);
    assert_eq!(host.read(&mut b, 0x02), before);
}

#[test]
fn a_cut_off_message_does_not_block_the_next_one() {
    let (mut b, mut host) = host(OCTOPUS);
    // A board reset in the middle of a write leaves the line low, then high again.
    let message = encode(&[0xF5, 0, 0x70 | 0x80], Some(1234));
    host.uart.send(&mut b, &message[..4], 0);
    b.advance(10_000_000);
    // Klipper tries up to five times.
    assert!((0..5).any(|_| host.read(&mut b, 0x06).is_some()));
}

#[test]
fn a_broken_uart_wire_gives_no_answer() {
    let (mut b, mut host) = host(OCTOPUS);
    b.control(r#"{"fault": "uart_open"}"#);
    assert_eq!(host.read(&mut b, 0x02), None);
    b.control(r#"{"fault": "none"}"#);
    assert!(host.read(&mut b, 0x02).is_some());
}

#[test]
fn reds_settings_give_the_microsteps_and_current_klipper_reports() {
    let names = vectors()["tmc"]["drivers"].as_object().unwrap().clone();
    assert_eq!(names.len(), 7);
    for name in names.keys() {
        let (mut b, mut host) = host(if name == "extruder" { EBB } else { OCTOPUS });
        let driver = init(&mut b, &mut host, name);
        assert_eq!(
            b.device.microsteps() as u64,
            driver["microsteps"].as_u64().unwrap()
        );
        let amps = driver["run_amps"].as_f64().unwrap() as f32;
        assert!((b.device.run_amps() - amps).abs() < 1e-6);

        // The motor turns on only when the enable pin goes low.
        assert!(b.world.power.iter().all(|p| !p.1));
        b.drive(pins().enable, Drive::High);
        b.drive(pins().enable, Drive::Low);
        assert_eq!(
            *b.world.power.last().unwrap(),
            (0, true, b.device.run_amps())
        );
        b.drive(pins().enable, Drive::High);
        assert!(!b.world.power.last().unwrap().1);
    }
}

#[test]
fn a_reset_flag_shows_after_power_up_and_klipper_can_clear_it() {
    let (mut b, mut host) = host(OCTOPUS);
    assert_eq!(host.read(&mut b, 0x01), Some(1));
    assert!(host.write(&mut b, 0x01, 1));
    assert_eq!(host.read(&mut b, 0x01), Some(0));
    b.control(r#"{"power_cycle": true}"#);
    assert_eq!(host.read(&mut b, 0x01), Some(1));
}

#[test]
fn overtemperature_switches_the_motor_off_and_reports_it() {
    let (mut b, mut host) = host(OCTOPUS);
    init(&mut b, &mut host, "stepper_x");
    b.drive(pins().enable, Drive::Low);
    b.control(r#"{"fault": "overtemperature"}"#);
    assert!(!b.world.power.last().unwrap().1);
    let status = host.read(&mut b, 0x6F).unwrap();
    assert_eq!(status & 0b11, 0b11, "otpw and ot");
    assert_eq!(host.read(&mut b, 0x01).unwrap() & 2, 2, "drv_err");
}

/// Moves with changes of direction and speed. Net +300 - 1500 + 7 = -1193.
const MOVES: [(u64, u32, i64, bool); 5] = [
    (20_000, 100, -50, true),
    (15_000, 200, 0, true),
    (15_000, 1, 0, false),
    (9_000, 1499, 3, false),
    (30_000, 7, 0, true),
];

fn count_steps(both_edges: bool, chopconf_dedge: bool) -> (Bench<Tmc2209>, Stepper) {
    let (mut b, mut host) = host(OCTOPUS);
    init(&mut b, &mut host, "stepper_x");
    if !chopconf_dedge {
        let chopconf = host.read(&mut b, 0x6C).unwrap();
        assert!(host.write(&mut b, 0x6C, chopconf & !(1 << 29)));
    }
    let mut stepper = Stepper::config(&mut b, pins().step, pins().dir, both_edges);
    b.drive(pins().enable, Drive::Low);
    stepper.run(&mut b, &MOVES);
    (b, stepper)
}

#[test]
fn every_step_counts_once_on_both_edges() {
    let (b, stepper) = count_steps(true, true);
    assert_eq!(b.world.steps.len(), 1807);
    assert_eq!(b.world.position(), stepper.position);
    assert_eq!(stepper.position, -1193);
    assert!(b.world.steps.iter().all(|s| s.3 == 32));
}

#[test]
fn every_step_counts_once_on_rising_edges_only() {
    let (b, stepper) = count_steps(false, false);
    assert_eq!(b.world.steps.len(), 1807);
    assert_eq!(b.world.position(), stepper.position);
}

#[test]
fn a_wrong_edge_setting_gives_the_wrong_distance() {
    // What a real driver does when `dedge` doesn't match the firmware: half or double.
    assert_eq!(count_steps(false, true).0.world.steps.len(), 2 * 1807);
    let half = count_steps(true, false).0.world.steps.len();
    assert!((903..=904).contains(&half));
}

#[test]
fn step_times_are_the_ones_the_firmware_scheduled() {
    let (b, _) = count_steps(true, true);
    let times: Vec<_> = b.world.steps.iter().map(|s| s.0).collect();
    // Steps 101 to 299 are 15,000 ticks apart at 180 MHz.
    for pair in times[101..300].windows(2) {
        assert!((pair[1] - pair[0]).abs_diff(83_333) <= 1);
    }
}

/// Klipper reads MSCNT to find how the driver's phase lines up with its own position
/// (`_handle_sync_mcu_pos`). The offset must stay the same wherever the motor stops.
#[test]
fn the_phase_offset_klipper_works_out_stays_put() {
    for dir_inverted in [false, true] {
        let (mut b, mut host) = host(OCTOPUS);
        init(&mut b, &mut host, "stepper_x");
        let mut stepper = Stepper::config(&mut b, pins().step, pins().dir, true);
        let phases = 32 * 4;
        let mut offsets = vec![];
        for m in MOVES {
            stepper.run(&mut b, &[m]);
            let mscnt = host.read(&mut b, 0x6A).unwrap();
            let driver_phase = if dir_inverted { mscnt } else { 1023 - mscnt };
            let phase = (driver_phase as f64 / 1024.0 * phases as f64 + 0.5) as i64 % phases;
            // The host counts in its own direction: up when DIR is high, unless `!` inverts it.
            let position = if dir_inverted {
                -stepper.position
            } else {
                stepper.position
            };
            offsets.push((phase - position).rem_euclid(phases));
        }
        assert!(offsets.iter().all(|&o| o == offsets[0]), "{offsets:?}");
    }
}

#[test]
fn a_board_reset_keeps_the_driver_settings() {
    let (mut b, mut host) = host(OCTOPUS);
    init(&mut b, &mut host, "stepper_x");
    let writes = host.read(&mut b, 0x02);
    let released: [Pin; 4] = [pins().step, pins().dir, pins().enable, pins().uart];
    for p in released {
        b.drive(p, Drive::Input(Pull::None));
    }
    b.advance(100_000_000);
    host.uart = TmcUart::config(&mut b, pins().uart);
    assert_eq!(host.read(&mut b, 0x02), writes);
    assert_eq!(b.device.microsteps(), 32);
    assert!(!b.device.enabled(), "the board pulls enable high");
}

#[test]
fn stallguard_falls_with_load_and_raises_diag() {
    let (mut b, mut host) = host(OCTOPUS);
    init(&mut b, &mut host, "stepper_x");
    // Sensorless homing, as `handle_homing_move_begin` sets it up.
    assert!(host.write(&mut b, 0x13, 0)); // TPWMTHRS
    assert!(host.write(&mut b, 0x14, 0xF_FFFF)); // TCOOLTHRS
    assert!(host.write(&mut b, 0x40, 100)); // SGTHRS
    let mut stepper = Stepper::config(&mut b, pins().step, pins().dir, true);
    b.drive(pins().enable, Drive::Low);
    b.drive(pins().diag.unwrap(), Drive::Input(Pull::None));
    stepper.run(&mut b, &[(18_000, 500, 0, true)]);
    b.world.load = 0.1;
    assert!(!b.read(pins().diag.unwrap()));
    assert_eq!(host.read(&mut b, 0x41), Some(460));
    b.world.load = 0.9;
    assert!(b.read(pins().diag.unwrap()));
    // At a standstill there is nothing to measure.
    b.advance(500_000_000);
    assert!(!b.read(pins().diag.unwrap()));
    assert_eq!(host.read(&mut b, 0x6F).unwrap() >> 31, 1, "stst");
}

#[test]
fn tstep_matches_klippers_speed_formula() {
    let (mut b, mut host) = host(OCTOPUS);
    init(&mut b, &mut host, "stepper_x");
    let mut stepper = Stepper::config(&mut b, pins().step, pins().dir, true);
    // 40 mm in 6400 steps, 100 mm/s: 16,000 steps a second.
    stepper.run(&mut b, &[(OCTOPUS / 16_000, 400, 0, true)]);
    let expected = 12e6 * (40.0 / 6400.0 / 8.0) / 100.0; // TMCtstepHelper
    let tstep = b.device.tstep(b.t);
    assert!((tstep as f64 - expected).abs() <= 1.0, "{tstep} {expected}");
}
