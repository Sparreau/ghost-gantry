//! Known answers for plastic: volumes, widths, heights, and beads for each line of G-code.

mod common;

use common::prints::*;
use common::*;
use sim_machine::{kind, section_mm2, Bead, EventKind, Spool};
use sim_types::World;

fn close(a: f64, b: f64, tol: f64) {
    assert!((a - b).abs() <= tol, "{a} should be within {tol} of {b}");
}

#[test]
fn a_straight_line_is_one_bead_of_the_right_size() {
    let mut r = ready([50.0, 100.0, 0.2]);
    let mut p = plan(&r);
    p.print(150.0, 100.0, 0.45, 0.2, 100.0);
    run(&mut r, p, ADVANCE, SHAPER);
    let b = beads(&r);
    let main: Vec<&Bead> = b.iter().filter(|b| b.length_mm() > 50.0).collect();
    assert_eq!(main.len(), 1, "{b:?}");
    close(main[0].width_um as f64, 450.0, 5.0);
    close(main[0].height_um as f64, 200.0, 2.0);
    close(main[0].temp_c10 as f64, 2550.0, 1.0);
    assert_eq!((main[0].tool, main[0].kind), (0, kind::UNKNOWN));
    assert!((main[0].start[2] - 0.2).abs() < 0.002);
    assert!(b.len() <= 3, "{b:?}");
}

#[test]
fn what_comes_out_of_the_nozzle_ends_up_in_beads() {
    for (advance, shaper) in [(ADVANCE, SHAPER), (0.0, None)] {
        let mut r = ready([60.0, 60.0, 0.2]);
        let mut p = plan(&r);
        let lines = part(&mut p, 3, 20.0);
        let asked = r.motor_mm(E);
        run(&mut r, p, advance, shaper);
        let fed = (r.motor_mm(E) - asked) * FILAMENT_MM2;
        let laid: f64 = beads(&r).iter().map(Bead::volume_mm3).sum();
        let total = r.m.plastic();
        println!(
            "{lines} lines: fed {fed:.2}, extruded {:.2}, laid {laid:.2}, held {:.4}",
            total.extruded, total.held
        );
        close(total.extruded / fed, 1.0, 0.002);
        close(laid / total.extruded, 1.0, 0.01);
        close((total.in_beads + total.held) / total.extruded, 1.0, 1e-9);
    }
}

#[test]
fn a_normal_print_gives_about_one_bead_for_each_line_of_gcode() {
    let mut r = ready([60.0, 60.0, 0.2]);
    let mut p = plan(&r);
    let lines = part(&mut p, 6, 40.0);
    run(&mut r, p, ADVANCE, SHAPER);
    let b = beads(&r);
    let of = |k: u8| b.iter().filter(|b| b.kind == k).count();
    let ratio = b.len() as f64 / lines as f64;
    println!(
        "{lines} lines, {} beads ({ratio:.2} each): {} strings, {} bridges, {} blobs",
        b.len(), of(kind::STRING), of(kind::BRIDGE), of(kind::PURGE)
    );
    let short = b.iter().filter(|b| b.length_mm() < 0.3).count();
    println!("{short} shorter than 0.3 mm");
    assert!((0.7..=1.5).contains(&ratio), "{ratio}");
    // Most of the length has the width the slicer asked for.
    let laid = |f: &dyn Fn(&Bead) -> bool| -> f64 {
        b.iter().filter(|b| f(b)).map(Bead::length_mm).sum()
    };
    let good = laid(&|b| (b.width_um as f64 - 420.0).abs() < 42.0);
    println!("{:.1}% of the length within 10% of its width", 100.0 * good / laid(&|_| true));
    assert!(good > 0.85 * laid(&|_| true));
}

#[test]
fn pressure_advance_matters() {
    // One line from slow to fast and back. Without pressure advance the change of speed shows.
    let spread = |advance: f64| {
        let mut r = ready([50.0, 100.0, 0.2]);
        let mut p = plan(&r);
        for (x, speed) in [(80.0, 20.0), (120.0, 120.0), (150.0, 20.0)] {
            p.print(x, 100.0, 0.45, 0.2, speed);
        }
        run(&mut r, p, advance, None);
        // Average distance of the width from the one asked for, away from the line's ends.
        let (mut off, mut length) = (0.0, 0.0);
        for b in beads(&r) {
            let part = (b.end[0].min(149.0) - b.start[0].max(60.0)).max(0.0) as f64;
            off += (b.width_um as f64 - 450.0).abs() * part;
            length += part;
        }
        assert!(length > 88.0, "a hole in the line");
        off / length
    };
    let (with, without) = (spread(0.035), spread(0.0));
    println!("width off by {with:.1} um with pressure advance, {without:.1} um without");
    assert!(without > 3.0 * with, "{with} {without}");
}

#[test]
fn without_pressure_advance_or_retraction_travel_leaves_a_string() {
    let strings = |retract: f64, advance: f64| {
        let mut r = ready([50.0, 100.0, 0.2]);
        let mut p = plan(&r);
        p.print(80.0, 100.0, 0.45, 0.2, 100.0);
        p.extrude(-retract, 30.0);
        p.line([120.0, 100.0, 0.2], 0.0, 300.0);
        p.extrude(retract, 30.0);
        p.print(150.0, 100.0, 0.45, 0.2, 100.0);
        run(&mut r, p, advance, None);
        // Beads in the middle of the gap.
        beads(&r).iter().filter(|b| b.end[0] > 81.0 && b.start[0] < 119.0).map(Bead::length_mm).sum::<f64>()
    };
    let (bad, good) = (strings(0.0, 0.0), strings(0.4, 0.035));
    println!("{bad:.1} mm of string without, {good:.1} mm with");
    assert!(bad > 5.0 && good < 1.0);
}

#[test]
fn a_second_layer_rests_on_the_first_and_a_gap_is_bridged() {
    let mut r = ready_with([50.0, 100.0, 0.25], 255.0, |c| c.perfect = true);
    let mut p = plan(&r);
    p.print(80.0, 100.0, 0.45, 0.25, 60.0);
    p.extrude(-0.4, 30.0);
    p.line([90.0, 100.0, 0.25], 0.0, 200.0);
    p.extrude(0.4, 30.0);
    p.print(120.0, 100.0, 0.45, 0.25, 60.0);
    p.extrude(-0.4, 30.0);
    // Two more layers on each end, then across the 10 mm between them.
    for z in [0.45, 0.65] {
        for (a, b) in [(50.0, 80.0), (90.0, 120.0)] {
            p.line([a, 100.0, z], 0.0, 200.0);
            p.extrude(0.4, 30.0);
            p.print(b, 100.0, 0.45, 0.2, 60.0);
            p.extrude(-0.4, 30.0);
        }
    }
    p.line([79.5, 100.0, 0.85], 0.0, 200.0);
    p.extrude(0.4, 30.0);
    p.print(90.5, 100.0, 0.45, 0.2, 30.0);
    run(&mut r, p, ADVANCE, SHAPER);
    let b = beads(&r);
    for (z, h) in [(0.25, 250.0), (0.45, 200.0), (0.65, 200.0)] {
        let long: Vec<_> =
            b.iter().filter(|b| (b.start[2] as f64 - z).abs() < 0.01 && b.length_mm() > 20.0).collect();
        assert_eq!(long.len(), 2, "at {z}: {b:?}");
        long.iter().for_each(|b| close(b.height_um as f64, h, 3.0));
        long.iter().for_each(|b| close(b.width_um as f64, 450.0, 13.5));
    }
    let bridge: Vec<_> = b.iter().filter(|b| b.kind == kind::BRIDGE).collect();
    assert_eq!(bridge.len(), 1, "{b:?}");
    // In the air it's a round strand of the same volume.
    let d = (section_mm2(0.45, 0.2) / std::f64::consts::FRAC_PI_4).sqrt() * 1e3;
    close(bridge[0].width_um as f64, d, 0.05 * d);
    assert_eq!(bridge[0].width_um, bridge[0].height_um);
}

#[test]
fn a_nozzle_too_close_spreads_the_line_and_too_far_leaves_it_round() {
    let width = |z: f64| {
        let mut r = ready([50.0, 100.0, z]);
        let mut p = plan(&r);
        // Flow meant for 0.45 x 0.2, whatever the real height.
        p.print(100.0, 100.0, 0.45, 0.2, 60.0);
        run(&mut r, p, ADVANCE, None);
        let b = beads(&r);
        *b.iter().max_by(|a, b| a.length_mm().total_cmp(&b.length_mm())).unwrap()
    };
    let (low, right, high) = (width(0.1), width(0.2), width(0.5));
    close(right.width_um as f64, 450.0, 5.0);
    assert!(low.width_um > 800 && low.height_um == 100, "{low:?}");
    assert!(high.width_um == high.height_um && high.width_um < 340, "{high:?}");
}

#[test]
fn a_purge_in_one_place_is_a_blob_and_nothing_is_lost() {
    let mut r = ready([20.0, 20.0, 5.0]);
    let mut p = plan(&r);
    p.extrude(10.0, 5.0);
    p.line([60.0, 20.0, 5.0], 0.0, 100.0);
    run(&mut r, p, 0.0, None);
    let b = beads(&r);
    let blobs: Vec<_> = b.iter().filter(|b| b.kind == kind::PURGE).collect();
    assert_eq!(blobs.len(), 1);
    close(blobs[0].volume_mm3() / (10.0 * FILAMENT_MM2), 1.0, 0.02);
    // It dropped onto the bed.
    close(blobs[0].start[2] as f64, blobs[0].height_um as f64 * 1e-3, 1e-3);
}

/// A usual PRINT_START: 25 mm of filament in a 40 mm line, 0.25 mm up. That's 1.5 mm^2, more than
/// fits under the nozzle, so it climbs around it. It used to be left as a ball where the line ends.
#[test]
fn a_purge_line_too_fat_for_its_gap_is_tall_and_leaves_no_ball() {
    let mut r = ready([320.0, 10.0, 0.25]);
    let mut p = plan(&r);
    p.line([280.0, 10.0, 0.25], 25.0, 500.0 / 60.0);
    p.extrude(-1.0, 500.0 / 60.0);
    p.line([280.0, 10.0, 0.3], 0.0, 15.0);
    p.line([250.0, 10.0, 0.3], 0.0, 4000.0 / 60.0);
    run(&mut r, p, ADVANCE, SHAPER);
    let b = beads(&r);
    assert!(b.iter().all(|b| b.length_mm() > 0.0), "{b:?}");
    let line = b.iter().max_by(|a, b| a.volume_mm3().total_cmp(&b.volume_mm3())).unwrap();
    close(line.length_mm(), 40.0, 1.5);
    assert_eq!(line.width_um, 3000);
    close(line.height_um as f64, 519.0, 25.0);
    // It rests on the bed.
    close(line.start[2] as f64 - line.height_um as f64 * 1e-3, 0.0, 0.03);
    let laid: f64 = b.iter().map(Bead::volume_mm3).sum();
    close(laid / r.m.plastic().extruded, 1.0, 0.01);
}

/// The same line asks for 12.5 mm^3/s. The test cube used to be printed at 210 C with ASA on the
/// spool, and that ground the filament here, before the cube itself.
#[test]
fn reds_purge_line_grinds_filament_that_is_far_too_cold() {
    let purge = |material: &str, celsius: f64| {
        let mut r = ready_with([320.0, 10.0, 0.25], celsius, |c| c.filament.material = material.into());
        let mut p = plan(&r);
        p.line([280.0, 10.0, 0.25], 25.0, 500.0 / 60.0);
        run(&mut r, p, ADVANCE, SHAPER);
        let ground = r.m.take_events().iter().any(|e| e.kind == EventKind::ExtruderSlipping);
        let out = r.m.plastic().extruded / (25.0 * FILAMENT_MM2);
        println!("{material} at {celsius} C: {:.0}% came out, ground: {ground}", 100.0 * out);
        (ground, out)
    };
    let (ground, out) = purge("ASA", 210.0);
    assert!(ground && out < 0.8, "{out}");
    for (material, celsius) in [("ASA", 255.0), ("ASA", 235.0), ("ABS", 255.0), ("PLA", 210.0)] {
        let (ground, out) = purge(material, celsius);
        assert!(!ground, "{material} at {celsius} C");
        close(out, 1.0, 0.01);
    }
}

#[test]
fn cold_plastic_doesnt_come_out() {
    let mut r = Rig::homed([50.0, 100.0, 0.2], |_| ());
    let mut p = plan(&r);
    p.print(150.0, 100.0, 0.45, 0.2, 100.0);
    run(&mut r, p, ADVANCE, None);
    assert_eq!(beads(&r).len(), 0);
    assert_eq!(r.m.plastic().extruded, 0.0);
    assert_eq!(r.m.take_events()[0].kind, EventKind::ExtruderSlipping);
    assert!(r.m.motor_load(r.t, E as u16) > 0.9);
}

#[test]
fn running_out_trips_the_sensors_one_after_the_other_and_stops_the_plastic() {
    let mut r = ready([50.0, 100.0, 0.2]);
    r.m.cut_filament(r.t, 100.0);
    let (pre, post) = (r.m.switch_id("pre_sensor").unwrap(), r.m.switch_id("post_sensor").unwrap());
    assert!(r.m.switch(r.t, pre) && r.m.switch(r.t, post));
    let mut tripped = None;
    let start = r.motor_mm(E);
    let mut p = plan(&r);
    for i in 0..10 {
        p.print(if i % 2 == 0 { 150.0 } else { 50.0 }, 100.0 + i as f64, 0.8, 0.3, 40.0);
    }
    let path = p.path(0.0, None);
    r.follow(path.seconds(), |t| path.motors(t), |r| {
        if tripped.is_none() && !r.m.switch(r.t, pre) {
            tripped = Some(r.motor_mm(E) - start);
        }
        false
    });
    // The end was 25 mm above the first sensor.
    close(tripped.unwrap(), 25.0, 0.01);
    // Past the gears nothing moves it, so the second sensor still sees the last piece.
    assert!(r.m.switch(r.t, post));
    let out = r.m.plastic().extruded / FILAMENT_MM2;
    close(out, 55.0, 0.2);
    let kinds: Vec<_> = r.m.take_events().into_iter().map(|e| e.kind).collect();
    assert!(kinds.contains(&EventKind::FilamentRanOut), "{kinds:?}");

    // A new spool, fed to the nozzle, prints in its own color.
    r.wait(1.0);
    let spool = Spool {
        tool: 4,
        material: "PETG".into(),
        color: "#ff8800".into(),
        diameter: 1.75,
        length_mm: 1000.0,
    };
    r.m.load_filament(r.t, spool).unwrap();
    assert!(r.m.switch(r.t, pre));
    let mut p = plan(&r);
    p.extrude(60.0, 5.0);
    run(&mut r, p, 0.0, None);
    assert_eq!(beads(&r).last().unwrap().tool, 4);
}
