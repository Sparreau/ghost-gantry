//! Heat against what an ordinary printer does: usual PID values, times and powers, and Klipper's safety checks.

mod common;

use common::*;
use sim_machine::{EventKind, Machine, MachineConfig};
use sim_types::{Id, Ns, World};

const TICK: Ns = (REPORT_S * 1e9) as Ns;

fn example() -> Machine {
    Machine::new(MachineConfig::example()).unwrap()
}

fn set_fans(m: &mut Machine, t: Ns, names: &[&str], duty: f32) {
    for n in names {
        let id = m.fan_id(n).unwrap();
        m.fan(t, id, duty);
    }
}

/// Runs a heater for a while. Returns each reading, and fails if Klipper would have shut down.
fn control(m: &mut Machine, h: &mut KlipperHeater, t: &mut Ns, seconds: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let end = *t + (seconds * 1e9) as Ns;
    let mut next_check = *t;
    while *t < end {
        let temp = h.update(m, *t);
        out.push((*t as f64 * 1e-9, temp));
        if *t >= next_check {
            next_check += 1_000_000_000;
            let ok = h.check.is_ok(*t as f64 * 1e-9, h.smoothed, h.target);
            assert!(ok, "Klipper: not heating at expected rate, at {temp:.1} C");
        }
        *t += TICK;
    }
    out
}

fn first_time(log: &[(f64, f64)], temp: f64) -> f64 {
    log.iter().find(|(_, c)| *c >= temp).expect("never got there").0 - log[0].0
}

fn highest(log: &[(f64, f64)]) -> f64 {
    log.iter().fold(f64::MIN, |a, b| a.max(b.1))
}

#[test]
fn energy_in_equals_energy_stored_and_lost() {
    let mut r = Rig::homed([50.0, 100.0, 0.3], |c| c.sensors.iter_mut().for_each(|s| s.noise_c = 0.0));
    let mut nozzle = KlipperHeater::nozzle(&r.m);
    nozzle.target = 255.0;
    r.m.heater(r.t, 1, 0.9);
    let all = ["fan", "hotend_fan", "controller_fan", "bedfan1", "bedfan2"];
    set_fans(&mut r.m, 0, &all, 0.5);
    control(&mut r.m, &mut nozzle, &mut r.t, 120.0);
    // Print, so that filament carries heat away too.
    let mut p = Plan::new(r.position(), r.motor_mm(E));
    for i in 0..20 {
        p.print(if i % 2 == 0 { 250.0 } else { 50.0 }, 100.0 + i as f64, 0.6, 0.3, 80.0);
    }
    let path = p.path(0.035, None);
    r.follow(path.seconds(), |t| path.motors(t), |_| false);
    let e = r.m.energy(r.t);
    assert!(e.to_filament > 100.0 && e.to_room > 1000.0 && e.stored > 10_000.0, "{e:?}");
    let missing = e.supplied - e.stored - e.to_room - e.to_filament;
    assert!(missing.abs() < 1e-6 * e.supplied, "{missing} J missing of {e:?}");
}

#[test]
fn the_hotend_heats_and_holds_with_usual_pid_values() {
    let mut m = example();
    let mut t = 0;
    set_fans(&mut m, 0, &["hotend_fan"], 1.0);
    let mut h = KlipperHeater::nozzle(&m);
    h.start(&mut m, t);
    h.target = 245.0;
    let log = control(&mut m, &mut h, &mut t, 240.0);
    let (rise, peak) = (first_time(&log, 244.0), highest(&log));
    println!("hotend: 25 to 245 C in {rise:.0} s, highest {peak:.1}");
    assert!((20.0..90.0).contains(&rise));
    assert!(peak < 252.0);
    let hold = |log: &[(f64, f64)]| log.iter().map(|(_, c)| (c - 245.0).abs()).fold(0.0, f64::max);
    assert!(hold(&log[600..]) < 1.0, "{}", hold(&log[600..]));

    // The part fan comes on at full speed: it dips, but nowhere near a fault.
    set_fans(&mut m, t, &["fan"], 1.0);
    let log = control(&mut m, &mut h, &mut t, 120.0);
    println!("part fan on: worst {:.1} C off", hold(&log));
    assert!(hold(&log) < 5.0);
    assert!(hold(&log[300..]) < 1.0);
    // Klipper's error count never got going.
    assert!(h.check.worst_error < 60.0, "{}", h.check.worst_error);

    // Down to the probing temperature, and settled there.
    h.target = 150.0;
    let log = control(&mut m, &mut h, &mut t, 300.0);
    let last = &log[log.len() - 200..];
    let off = last.iter().map(|(_, c)| (c - 150.0).abs()).fold(0.0, f64::max);
    println!("holding 150 C: within {off:.1} C");
    assert!(off < 2.0, "{off}");
}

#[test]
fn the_bed_heats_and_holds_with_usual_pid_values() {
    let mut m = example();
    let mut t = 0;
    let mut h = KlipperHeater::bed(&m);
    h.start(&mut m, t);
    h.target = 110.0;
    let log = control(&mut m, &mut h, &mut t, 3600.0);
    let (rise, peak) = (first_time(&log, 109.0), highest(&log));
    let s = m.snapshot(t);
    println!(
        "bed: 25 to 110 C in {:.1} min, highest {peak:.1}; after an hour the sheet is at {:.1}, \
         the chamber at {:.1}, power {:.0}%",
        rise / 60.0, s.bed_surface, s.temps[2], 100.0 * s.heaters[1]
    );
    assert!((240.0..1200.0).contains(&rise));
    assert!(peak < 113.0);
    assert!(log[3000..].iter().all(|(_, c)| (c - 110.0).abs() < 1.0));
    // The sheet is well below the thermistor, as a thermometer on a real one shows.
    assert!((80.0..100.0).contains(&s.bed_surface));
}

/// Klipper's own tuning, run on the simulator, should land near the values the other tests use.
#[test]
fn pid_calibrate_gives_about_the_usual_values() {
    for (name, max_power, target, usual) in [
        ("extruder", 1.0, 245.0, [26.0, 5.2, 32.5]),
        ("heater_bed", 0.9, 100.0, [50.0, 2.2, 284.0]),
    ] {
        let mut m = self::example();
        let got = pid_calibrate(&mut m, &mut 0, name, max_power, target);
        println!("{name}: Kp {:.1} Ki {:.2} Kd {:.0}, usual {usual:?}", got[0], got[1], got[2]);
        // Kp and Ki hold all there is: how far it swings and how fast. Kd is Kp^2 / 4 Ki, which
        // only squares what Kp is off by.
        assert!((got[2] - got[0].powi(2) / (4.0 * got[1])).abs() < 1e-6 * got[2]);
        for (g, r) in got[..2].iter().zip(usual) {
            assert!((g / r).ln().abs() < 1.5f64.ln(), "{name}: {got:.2?} is far from {usual:?}");
        }
    }
}

/// The room, the bed's and the nozzle's power, and the chamber, in a long print.
#[test]
fn a_long_print_settles_at_believable_numbers() {
    let mut m = example();
    let mut t = 0;
    set_fans(&mut m, 0, &["hotend_fan"], 1.0);
    set_fans(&mut m, 0, &["bedfan1", "bedfan2", "bedfan3"], 0.3);
    let (mut bed, mut nozzle) = (KlipperHeater::bed(&m), KlipperHeater::nozzle(&m));
    (bed.target, nozzle.target) = (115.0, 265.0);
    let (mut duty, mut n) = ([0.0; 2], 0.0);
    while t < 12_000_000_000_000 {
        bed.update(&mut m, t);
        nozzle.update(&mut m, t);
        t += TICK;
        if t > 11_000_000_000_000 {
            let s = m.snapshot(t);
            duty = [duty[0] + s.heaters[0] as f64, duty[1] + s.heaters[1] as f64];
            n += 1.0;
        }
    }
    let s = m.snapshot(t);
    let (nozzle, bed) = (duty[0] / n, duty[1] / n);
    println!(
        "holding 265/115 C: nozzle {:.0}% (without plastic flowing), bed {:.0}%, \
         chamber {:.1} C, toolhead {:.1}, sheet {:.1}",
        100.0 * nozzle, 100.0 * bed, s.temps[2], s.temps[3], s.bed_surface
    );
    assert!((0.27..0.36).contains(&nozzle), "{nozzle}");
    assert!((0.36..0.41).contains(&bed), "{bed}");
    assert!((s.temps[2] - 53.0).abs() < 2.0, "{}", s.temps[2]);
    assert!((s.temps[3] - 78.0).abs() < 4.0, "{}", s.temps[3]);
}

/// With a hot nozzle sensor's usual noise, Klipper's checks still pass, and the reading and the heater
/// wobble a believable amount.
#[test]
fn sensor_noise_wobbles_the_heater_a_believable_amount() {
    let mut cfg = MachineConfig::example();
    // 0.60 converter counts in one reading, which is 0.25 C at 265 C. A reading averages eight.
    cfg.sensors[0].noise_c = 0.25 * 8f64.sqrt();
    let mut m = Machine::new(cfg).unwrap();
    let mut t = 0;
    set_fans(&mut m, 0, &["hotend_fan"], 1.0);
    let mut h = KlipperHeater::nozzle(&m);
    h.start(&mut m, t);
    h.target = 265.0;
    control(&mut m, &mut h, &mut t, 300.0);
    let (mut temps, mut duties) = (Vec::new(), Vec::new());
    for _ in 0..4000 {
        // Klipper's log has the readings themselves, not the smoothed temperature.
        temps.push(h.update(&mut m, t));
        duties.push(m.snapshot(t).heaters[0] as f64);
        assert!(h.check.is_ok(t as f64 * 1e-9, h.smoothed, h.target));
        t += TICK;
    }
    let sd = |v: &[f64]| {
        let mean = v.iter().sum::<f64>() / v.len() as f64;
        (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / v.len() as f64).sqrt()
    };
    let (temp, duty) = (sd(&temps), sd(&duties));
    // How alike the reading is to itself some seconds later. A real one swings with a rhythm of 5 to 6 s.
    let mean = temps.iter().sum::<f64>() / temps.len() as f64;
    let alike = |s: f64| {
        let n = (s * 1e9 / TICK as f64).round() as usize;
        let pairs = temps.iter().zip(&temps[n..]);
        let sum: f64 = pairs.map(|(a, b)| (a - mean) * (b - mean)).sum();
        sum / (temps.len() - n) as f64 / temp.powi(2)
    };
    println!(
        "wobble: {temp:.2} C , {duty:.3} of full power, like itself after \
         3 s: {:.2}, after 5.4 s: {:.2}",
        alike(3.0), alike(5.4)
    );
    assert!((0.33..0.47).contains(&temp), "{temp}");
    assert!((0.065..0.095).contains(&duty), "{duty}");
    assert!(alike(3.0) < -0.3 && alike(5.4) > 0.2);
}

/// Wide limits: from these a real printer's time depends on its heaters and its enclosure.
#[test]
fn heating_up_takes_a_believable_time() {
    // Seconds at full power between two temperatures.
    let time = |heater: Id, duty: f32, from: f64, to: f64, fans: &[&str]| {
        let mut m = example();
        set_fans(&mut m, 0, &["hotend_fan"], 1.0);
        set_fans(&mut m, 0, fans, 0.3);
        m.heater(0, heater, duty);
        let mut t = 0;
        let mut reach = |c: f64| {
            while (m.temperature(t, heater) as f64) < c {
                t += 100_000_000;
            }
            t as f64 * 1e-9
        };
        let start = reach(from);
        reach(to) - start
    };
    let bed = time(1, 0.9, 25.6, 110.0, &["bedfan1", "bedfan2", "bedfan3"]);
    let nozzle = [time(0, 1.0, 25.6, 150.0, &[]), time(0, 1.0, 150.0, 265.0, &[])];
    println!("bed to 110 C: {bed:.0} s; nozzle to 150 C, then 265: {nozzle:.1?} s");
    assert!((320.0..540.0).contains(&bed), "{bed}");
    assert!((9.0..17.0).contains(&nozzle[0]) && (14.0..24.0).contains(&nozzle[1]), "{nozzle:?}");
}

#[test]
fn a_dead_heater_or_a_loose_thermistor_trips_klippers_check() {
    for (fault, heater) in [
        ("hotend_heater_dead", "extruder"),
        ("bed_heater_dead", "heater_bed"),
        ("hotend_sensor_loose", "extruder"),
    ] {
        let mut m = example();
        let mut t = 0;
        let mut h = match heater {
            "extruder" => KlipperHeater::nozzle(&m),
            _ => KlipperHeater::bed(&m),
        };
        h.start(&mut m, 0);
        h.target = 100.0;
        control(&mut m, &mut h, &mut t, 1200.0);
        m.set_fault(t, fault, true).unwrap();
        let since = t;
        let mut tripped = false;
        while !tripped && t < since + 1_200_000_000_000 {
            for _ in 0..3 {
                h.update(&mut m, t);
                t += TICK;
            }
            tripped = !h.check.is_ok(t as f64 * 1e-9, h.smoothed, h.target);
        }
        println!("{fault}: caught after {} s", (t - since) / 1_000_000_000);
        assert!(tripped, "{fault} went unnoticed");
    }
}

#[test]
fn without_its_fan_the_hotend_jams() {
    let mut m = example();
    let mut t = 0;
    set_fans(&mut m, 0, &["hotend_fan"], 1.0);
    let mut h = KlipperHeater::nozzle(&m);
    h.start(&mut m, 0);
    h.target = 265.0;
    // A long print's chamber.
    let mut bed = KlipperHeater::bed(&m);
    bed.target = 115.0;
    while t < 3_600_000_000_000 {
        bed.update(&mut m, t);
        h.update(&mut m, t);
        t += TICK;
    }
    assert!(m.take_events().is_empty());
    m.set_fault(t, "hotend_fan_stopped", true).unwrap();
    let since = t;
    while m.take_events().iter().all(|e| e.kind != EventKind::HeatCreep) {
        bed.update(&mut m, t);
        h.update(&mut m, t);
        t += TICK;
        assert!(t - since < 1_800_000_000_000, "no jam: toolhead {}", m.snapshot(t).temps[3]);
    }
    println!("jammed after {} s without its fan", (t - since) / 1_000_000_000);
}

#[test]
fn fans_spin_up_run_down_and_wont_start_on_too_little() {
    let mut m = example();
    let fan = m.fan_id("fan").unwrap();
    m.fan(0, fan, 1.0);
    let early = m.fan_rps(100_000_000, fan);
    let late = m.fan_rps(3_000_000_000, fan);
    assert!(early > 10.0 && early < 0.5 * late && (late - 110.0).abs() < 0.2, "{early} {late}");
    // Already spinning, it follows a duty too low to start on; stopped, it doesn't.
    m.fan(3_000_000_000, fan, 0.05);
    assert!(m.fan_rps(6_000_000_000, fan) > 5.0);
    m.fan(6_000_000_000, fan, 0.0);
    assert!(m.fan_rps(9_000_000_000, fan) < 0.1);
    m.fan(9_000_000_000, fan, 0.05);
    assert!(m.fan_rps(12_000_000_000, fan) < 0.1);
}

#[test]
fn how_often_it_is_asked_makes_no_difference() {
    let run = |every: Ns| {
        let mut m = example();
        m.heater(0, 0, 0.6);
        m.heater(0, 1, 0.9);
        let mut t = 0;
        while t < 60_000_000_000 {
            t += every;
            m.temperature(t, 0);
        }
        m.snapshot(60_000_000_000).temps
    };
    for (a, b) in run(1_000_000).iter().zip(run(1_000_000_000)) {
        assert!((a - b).abs() < 1e-4, "{a} {b}");
    }
}
