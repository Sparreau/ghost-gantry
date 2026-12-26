mod common;

use common::klipper::{digital_out, tachometer_rpm};
use common::{pin, Bench};
use sim_devices::*;
use sim_types::{Device, Drive, Pull};

const EBB: u64 = 64_000_000;
const MS: u64 = EBB / 1000;

/// Average duty the machine was told, weighted by time, from `from` to `to` in milliseconds.
fn average(log: &[(u64, f32)], from: u64, to: u64) -> f64 {
    let (from, to) = (from * 1_000_000, to * 1_000_000);
    let mut total = 0.0;
    for (i, &(start, duty)) in log.iter().enumerate() {
        let end = log.get(i + 1).map_or(to, |next| next.0);
        let span = end.min(to).saturating_sub(start.max(from));
        total += duty as f64 * span as f64;
    }
    total / (to - from) as f64
}

/// Klipper's heaters: software PWM with a 100 ms cycle.
#[test]
fn a_heater_gets_the_duty_klipper_set() {
    let heater = pin("PB13");
    let mut b = Bench::new(Heater::new("hotend", heater, 0, false), EBB);
    b.drive(heater, Drive::Low);
    let cycle = 100 * MS;
    digital_out(
        &mut b,
        heater,
        cycle,
        &[
            (cycle * 35 / 100, 1000 * MS),
            // A new setting in the middle of a cycle, as Klipper sends every 300 ms.
            (cycle * 80 / 100, 1030 * MS),
            (cycle, 1000 * MS),
            (0, 1000 * MS),
        ],
    );
    let log = &b.world.heater;
    assert!((average(log, 200, 1000) - 0.35).abs() < 0.001);
    assert!((average(log, 1300, 2000) - 0.80).abs() < 0.001);
    assert_eq!(average(log, 2300, 3000), 1.0);
    assert_eq!(average(log, 3300, 4000), 0.0);
    // The energy over the whole run is right to within a cycle's worth.
    let energy = 0.35 * 1000.0 + 0.8 * 1030.0 + 1000.0;
    assert!((average(log, 0, 4030) * 4030.0 - energy).abs() < 100.0);
    assert_eq!(b.device.next_event(), None);
}

/// The part fan: `kick_start_time: 0.5`, then 40%, with a 10 ms cycle.
#[test]
fn a_fan_gets_its_kick_start_and_then_its_speed() {
    let fan = pin("PB14");
    let mut b = Bench::new(Fan::new("part", fan, 0, false), EBB);
    b.drive(fan, Drive::Low);
    let cycle = 10 * MS;
    let low = cycle * 40 / 100;
    digital_out(
        &mut b,
        fan,
        cycle,
        &[(cycle, 500 * MS), (low, 500 * MS), (0, 100 * MS)],
    );
    let log = &b.world.fan;
    assert_eq!(average(log, 1, 500), 1.0);
    assert!((average(log, 530, 1000) - 0.4).abs() < 0.001);
    assert_eq!(log.last().unwrap().1, 0.0);
    // The duty is steady, not flickering with every edge.
    assert!(log.len() < 20, "{} updates", log.len());
}

#[test]
fn very_small_and_very_large_duties_are_measured() {
    for percent in [1, 5, 95, 99] {
        let fan = pin("PA0");
        let mut b = Bench::new(Fan::new("fan", fan, 0, false), EBB);
        b.drive(fan, Drive::Low);
        digital_out(&mut b, fan, 10 * MS, &[(MS / 10 * percent, 500 * MS)]);
        let measured = average(&b.world.fan, 100, 500);
        assert!(
            (measured - percent as f64 / 100.0).abs() < 0.001,
            "{percent}: {measured}"
        );
    }
}

#[test]
fn hardware_pwm_sets_the_duty_at_once() {
    let heater = pin("PA3");
    let mut b = Bench::new(Heater::new("bed", heater, 1, false), 180_000_000);
    b.device.on_pwm(5, heater, 0.42, &mut b.world);
    assert_eq!(b.world.heater, [(5, 0.42)]);
    let mut b = Bench::new(Heater::new("inverted", heater, 1, true), 180_000_000);
    b.device.on_pwm(5, heater, 0.25, &mut b.world);
    assert_eq!(b.world.heater, [(5, 0.75)]);
}

#[test]
fn a_board_reset_turns_a_heater_off() {
    for active_low in [false, true] {
        let heater = pin("PA3");
        let mut b = Bench::new(Heater::new("bed", heater, 0, active_low), 180_000_000);
        b.drive(heater, if active_low { Drive::High } else { Drive::Low });
        assert!(b.world.heater.is_empty());
        b.toggle(heater);
        b.advance(5_000_000_000);
        assert_eq!(b.world.heater, [(0, 1.0)]);
        b.drive(heater, Drive::Input(Pull::None));
        assert_eq!(b.world.heater.last().unwrap().1, 0.0);
    }
}

/// A part fan: `tachometer_ppr: 1`, polled every 1.5 ms.
#[test]
fn klipper_reads_the_fan_speed_from_the_tachometer() {
    for ppr in [1.0, 2.0] {
        for rpm in [0.0, 600.0, 3000.0, 5000.0] {
            let tach = pin("PB15");
            let fan = Fan::new("part", pin("PB14"), 0, false).with_tachometer(tach, ppr);
            let mut b = Bench::new(fan, EBB);
            b.world.rps = rpm / 60.0;
            let read = tachometer_rpm(&mut b, tach, ppr as f64);
            assert!(
                (read - rpm as f64).abs() <= rpm as f64 * 0.01,
                "{rpm} read as {read}"
            );
        }
    }
}

#[test]
fn a_stopped_fan_stays_stopped_until_the_fault_is_cleared() {
    let (pwm, tach) = (pin("PB14"), pin("PB15"));
    let fan = Fan::new("part", pwm, 0, false).with_tachometer(tach, 1.0);
    let mut b = Bench::new(fan, EBB);
    b.drive(pwm, Drive::High);
    b.advance(1_000_000);
    b.control(r#"{"fault": "stopped"}"#);
    b.drive(pwm, Drive::Low);
    b.advance(1_000_000);
    b.drive(pwm, Drive::High);
    b.advance(10_000_000);
    let duties: Vec<f32> = b.world.fan.iter().map(|f| f.1).collect();
    assert_eq!(duties, [1.0, 0.0]);
    assert_eq!(b.status()["fault"], "stopped");
    let refused = b
        .device
        .control(b.t, r#"{"fault": "melted"}"#, &mut b.world);
    assert!(refused.unwrap_err().starts_with("part: unknown command"));
    assert_eq!(b.status()["fault"], "stopped");
    b.control(r#"{"fault": "none"}"#);
    assert_eq!(b.world.fan.last().unwrap().1, 1.0);
}

#[test]
fn a_heater_can_be_unplugged_or_stuck_on() {
    let heater = pin("PB13");
    let mut b = Bench::new(Heater::new("hotend", heater, 0, false), EBB);
    b.drive(heater, Drive::High);
    b.control(r#"{"fault": "open"}"#);
    assert_eq!(b.world.heater.last().unwrap().1, 0.0);
    b.control(r#"{"fault": "stuck_on"}"#);
    b.drive(heater, Drive::Low);
    assert_eq!(b.world.heater.last().unwrap().1, 1.0);
    b.control(r#"{"fault": "none"}"#);
    assert_eq!(b.world.heater.last().unwrap().1, 0.0);
}

#[test]
fn the_case_light_and_the_beeper_report_what_they_do() {
    let light = pin("PB11");
    let mut b = Bench::new(Light::new("case", light, false), 180_000_000);
    b.drive(light, Drive::Low);
    digital_out(&mut b, light, 1_800_000, &[(1_800_000 / 4, 180_000_000)]);
    assert!((b.device.brightness() - 0.25).abs() < 1e-3);

    let beeper = pin("PE8");
    let mut b = Bench::new(Beeper::new("beeper", beeper), 180_000_000);
    b.drive(beeper, Drive::Low);
    assert_eq!(b.device.tone(), None);
    let cycle = 180_000_000 / 2000;
    digital_out(&mut b, beeper, cycle, &[(cycle / 2, 18_000_000)]);
    assert!((b.device.tone().unwrap() - 2000.0).abs() < 1.0);
    b.write(beeper, false);
    b.advance(10_000_000);
    assert_eq!(b.device.tone(), None);
}
