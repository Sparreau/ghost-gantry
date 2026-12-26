//! The browser's commands: what works, and what is refused with which words.

mod common;

use common::*;
use sim_machine::{EventKind, Machine, MachineConfig, Spool, FAULTS};
use sim_types::World;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn spool(material: &str, color: &str, diameter: f64) -> Spool {
    Spool { tool: 2, material: material.into(), color: color.into(), diameter, length_mm: 5000.0 }
}

fn refused(r: Result<(), String>, words: &str) {
    let e = r.expect_err("should be refused");
    assert!(e.contains(words), "\"{e}\" doesn't mention \"{words}\"");
}

const SECOND: u64 = 1_000_000_000;

#[test]
fn filament_can_be_changed_but_only_when_it_makes_sense() {
    let mut r = Rig::homed([165.0, 165.0, 20.0], |_| ());
    r.wait(2.0);
    refused(r.m.load_filament(r.t, spool("PLA", "#ff0000", 1.75)), "already filament");
    refused(r.m.unload_filament(r.t, 5), "Tool 5 isn't loaded");
    refused(r.m.unload_filament(r.t, 0), "still grips");
    // As an UNLOAD_FILAMENT macro does: 50 mm back.
    let mut p = Plan::new(r.position(), r.motor_mm(E));
    p.extrude(-50.0, 25.0);
    let path = p.path(0.0, None);
    r.follow(path.seconds(), |t| path.motors(t), |_| false);
    refused(r.m.unload_filament(r.t, 0), "moving");
    r.wait(1.0);
    r.m.unload_filament(r.t, 0).unwrap();
    refused(r.m.unload_filament(r.t, 0), "no filament");
    assert_eq!(r.m.snapshot(r.t).filament, None);
    let pre = r.m.switch_id("pre_sensor").unwrap();
    assert!(!r.m.switch(r.t, pre));

    refused(r.m.load_filament(r.t, spool("cheese", "#ff0000", 1.75)), "Unknown material");
    refused(r.m.load_filament(r.t, spool("PLA", "red", 1.75)), "isn't a color");
    refused(r.m.load_filament(r.t, spool("PLA", "#ff0000", 2.85)), "1.75 mm");
    r.m.load_filament(r.t, spool("abs-gf", "#ff0000", 1.75)).unwrap();
    let f = r.m.snapshot(r.t).filament.unwrap();
    assert_eq!((f.tool, f.material.as_str()), (2, "abs-gf"));
    assert!((f.length_mm - 5000.0).abs() < 1e-6);
    // That's what makes Klipper run a filament sensor's insert_gcode.
    assert!(r.m.switch(r.t, pre));
}

#[test]
fn the_plate_comes_off_only_when_still_cool_and_clear() {
    let mut m = Machine::new(MachineConfig::example()).unwrap();
    refused(m.change_plate(0, "marble"), "Unknown plate");
    m.heater(0, 1, 0.9);
    let hot = 1200 * SECOND;
    m.heater(hot, 1, 0.0);
    refused(m.change_plate(hot, "smooth_pei"), "Let it cool");
    refused(m.clear_bed(hot), "Let it cool");
    let cool = hot + 4 * 3600 * SECOND;
    m.change_plate(cool, "smooth_pei").unwrap();
    let s = m.snapshot(cool + 10_000_000);
    assert_eq!((s.pose.plate, s.plate_type.as_str()), (1, "smooth_pei"));
    m.clear_bed(cool + SECOND).unwrap();
    assert_eq!(m.snapshot(cool + 2 * SECOND).pose.plate, 2);

    let mut r = Rig::homed([165.0, 165.0, 2.0], |_| ());
    r.wait(1.0);
    refused(r.m.change_plate(r.t, "smooth_pei"), "Raise it to 10 mm");
    r.go([165.0, 165.0, 15.0], 15.0, 350.0);
    refused(r.m.change_plate(r.t, "smooth_pei"), "moving");
    r.wait(1.0);
    r.m.change_plate(r.t, "smooth_pei").unwrap();
}

#[test]
fn the_toolhead_can_be_pushed_only_with_its_motors_off() {
    let mut r = Rig::homed([165.0, 165.0, 20.0], |_| ());
    refused(r.m.move_by_hand(r.t, 10.0, 10.0), "motors are holding");
    r.m.motor_power(r.t, 0, false, 0.0);
    r.m.motor_power(r.t, 1, false, 0.0);
    r.m.move_by_hand(r.t, 10.0, 500.0).unwrap();
    let [x, y, _] = r.m.exact_xyz(r.t);
    assert!((x - 10.0).abs() < 1e-3 && (y - 338.0).abs() < 1e-3, "{x} {y}");
    // The belts turned the rotors: A by 18 mm of 40 to a turn, B by -328.
    let s = r.m.snapshot(r.t + 10_000_000);
    let turn = std::f64::consts::TAU / 40.0;
    assert!((s.pose.motors[0] - 18.0 * turn).abs() < 1e-3, "{:?}", s.pose.motors);
    assert!((s.pose.motors[1] + 328.0 * turn).abs() < 1e-3);
}

#[test]
fn every_fault_switches_on_and_off_again() {
    let mut m = Machine::new(MachineConfig::example()).unwrap();
    refused(m.set_fault(0, "gremlins", true), "loose_belt");
    assert_eq!(m.faults().len(), FAULTS.len());
    for (i, (_, name, _)) in FAULTS.iter().enumerate() {
        let t = i as u64 * SECOND;
        m.set_fault(t, name, true).unwrap();
        m.set_fault(t, name, true).unwrap();
        let on: Vec<_> = m.faults().into_iter().filter(|f| f.on).collect();
        assert_eq!((on.len(), on[0].name), (1, *name));
        m.set_fault(t, name, false).unwrap();
        assert!(m.faults().iter().all(|f| !f.on));
    }
}

#[test]
fn a_stuck_tap_never_triggers() {
    let mut r = Rig::homed([165.0, 165.0, 1.0], |_| ());
    r.m.set_fault(r.t, "tap_stuck", true).unwrap();
    r.go([165.0, 165.0, -3.0], 5.0, 350.0);
    let tap = r.m.switch_id("tap").unwrap();
    assert!(!r.m.switch(r.t, tap));
    r.m.set_fault(r.t, "tap_stuck", false).unwrap();
    assert!(r.m.switch(r.t, tap));
}

#[test]
fn a_frame_has_the_protocols_fields() {
    let mut r = Rig::homed([165.0, 165.0, 20.0], |_| ());
    r.wait(0.5);
    r.m.snapshot(r.t);
    r.go([170.0, 165.0, 20.0], 100.0, 3000.0);
    let names = r.m.names();
    let f = serde_json::Value::Object(r.m.snapshot(r.t).frame(&names, true));
    for key in ["t", "motors", "xyz", "gantry", "tap", "temps", "fans", "beads", "plate", "track"] {
        assert!(!f[key].is_null(), "no {key} in {f}");
    }
    assert_eq!(f["motors"].as_object().unwrap().len(), 7);
    assert_eq!(f["gantry"].as_array().unwrap().len(), 4);
    let track = &f["track"];
    let n = track["xyz"].as_array().unwrap().len();
    assert!(n > 20);
    for list in ["gantry", "tap"] {
        assert_eq!(track[list].as_array().unwrap().len(), n);
    }
    assert_eq!(track["motors"]["stepper_z3"].as_array().unwrap().len(), n);
    assert_eq!(track["xyz"][n - 1], f["xyz"]);
    assert_eq!(track["motors"]["stepper_x"][n - 1], f["motors"]["stepper_x"]);
    println!("a frame with {n} positions is {} bytes", f.to_string().len());
}

#[test]
fn build_files_are_checked() {
    let example = include_str!("../machines/example.toml");
    let broken = |from: &str, to: &str| {
        assert!(example.contains(from));
        MachineConfig::from_build_file(&example.replacen(from, to, 1)).unwrap_err().to_string()
    };
    assert!(broken("drives = \"b\"", "drives = \"a\"").contains("exactly one"));
    assert!(broken("trigger_mm", "triger_mm").contains("triger_mm"));
    assert!(broken("hz = [50.0, 36.0]", "hz = [0.0, 36.0]").contains("resonance"));
    assert!(MachineConfig::from_build_file("[printer]\n").unwrap_err().to_string().contains("[machine]"));
    // Other sections of a build file are none of its business.
    let whole = format!("[printer]\nname = \"SIM example\"\n{example}");
    assert_eq!(MachineConfig::from_build_file(&whole).unwrap().motors.len(), 7);
}

#[test]
fn a_crash_shifts_everything_after_it_once() {
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    let there_and_back = |r: &mut Rig, speed: f64| {
        r.go([180.0, 110.0, 20.0], speed, 3000.0);
        r.go([100.0, 100.0, 20.0], speed, 3000.0);
        r.wait(0.3);
        let [x, y, _] = r.m.exact_xyz(r.t);
        [x - 100.0, y - 100.0]
    };
    let still = |at: [f64; 2]| at[0].abs() < 0.007 && at[1].abs() < 0.007;
    assert!(still(there_and_back(&mut r, 200.0)));
    r.m.set_fault(r.t, "crashed_toolhead", true).unwrap();
    // Not at a crawl.
    assert!(still(there_and_back(&mut r, 30.0)));
    assert!(r.m.take_events().is_empty() && r.m.faults().iter().any(|f| f.on));
    let shifted = there_and_back(&mut r, 200.0);
    let events: Vec<_> = r.m.take_events().into_iter().map(|e| e.kind).collect();
    println!("shifted by {shifted:.2?} mm: {events:?}");
    assert_eq!(events[0], EventKind::Crashed { axis: 'x' });
    assert!(events.contains(&EventKind::LostSteps { motor: 0 }));
    // Whole electrical cycles: 0.8 mm of belt, 0.4 mm of X and of Y for one motor.
    assert!((-6.0..-0.7).contains(&shifted[0]) && shifted[1].abs() < 3.0, "{shifted:?}");
    let lost = [r.m.lost_steps(0), r.m.lost_steps(1)];
    assert!(lost.iter().all(|n| *n > 0 && n % 4 == 0), "{lost:?}");
    // That was it.
    assert!(r.m.faults().iter().all(|f| !f.on));
    let after = there_and_back(&mut r, 200.0);
    assert!((after[0] - shifted[0]).abs() < 0.007 && (after[1] - shifted[1]).abs() < 0.007);
    assert_eq!([r.m.lost_steps(0), r.m.lost_steps(1)], lost);
}

#[test]
fn a_can_cable_can_only_break_if_there_is_one() {
    let mut m = Machine::new(MachineConfig::example()).unwrap();
    refused(m.set_fault(0, "can_dropout", true), "Unknown fault");
    let broken = Arc::new(AtomicBool::new(false));
    m.set_can_cable(broken.clone());
    assert_eq!(m.faults().len(), FAULTS.len() + 1);
    m.set_fault(0, "can_dropout", true).unwrap();
    assert!(broken.load(Ordering::Relaxed));
    m.set_fault(0, "can_dropout", false).unwrap();
    assert!(!broken.load(Ordering::Relaxed));
}
