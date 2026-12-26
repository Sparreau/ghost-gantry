//! Plastic that does something by itself: threads, sagging lines, and a print that comes loose.
//! The amounts are estimates, so these check which way they go and how big they roughly are.

mod common;

use common::prints::*;
use common::*;
use sim_machine::{kind, Bead, Moved};
use sim_types::World;

const PART_FAN: &str = "fan";

fn part_fan(r: &mut Rig, speed: f32) {
    let fan = r.m.fan_id(PART_FAN).unwrap();
    r.m.fan(r.t, fan, speed);
    r.wait(3.0);
}

/// How far a bead's lower end is below `z`, mm.
fn drop(b: &Bead, z: f64) -> f64 {
    z - b.start[2].min(b.end[2]) as f64
}

fn deepest(beads: &[Bead], z: f64) -> f64 {
    beads.iter().map(|b| drop(b, z)).fold(0.0, f64::max)
}

/// Twenty short lines with a travel of `far` mm between them. Returns the threads.
fn threads(celsius: f64, retract: f64, far: f64) -> Vec<Bead> {
    let mut r = ready_with([50.0, 50.0, 0.2], celsius, |_| ());
    let mut p = plan(&r);
    for i in 0..20 {
        let y = 50.0 + 2.0 * i as f64;
        p.print(60.0, y, 0.45, 0.2, 60.0);
        p.extrude(-retract, 30.0);
        p.line([60.0 + far, y, 0.2], 0.0, 300.0);
        p.extrude(retract, 30.0);
        p.print(70.0 + far, y, 0.45, 0.2, 60.0);
        p.extrude(-0.8, 30.0);
        p.line([50.0, y + 2.0, 0.2], 0.0, 300.0);
        p.extrude(0.8, 30.0);
    }
    run(&mut r, p, ADVANCE, SHAPER);
    let b = beads(&r);
    let laid: f64 = b.iter().map(Bead::volume_mm3).sum();
    let total = r.m.plastic();
    assert!((laid / total.extruded - 1.0).abs() < 0.01, "{laid} of {total:?}");
    assert!(((total.in_beads + total.held) / total.extruded - 1.0).abs() < 1e-9);
    b.into_iter().filter(|b| b.kind == kind::STRING).collect()
}

#[test]
fn a_well_tuned_print_draws_no_threads_and_a_bad_one_does() {
    let tell = |name: &str, celsius: f64, retract: f64, far: f64| {
        let t = threads(celsius, retract, far);
        let mm3: f64 = t.iter().map(Bead::volume_mm3).sum();
        let widest = t.iter().map(|b| b.width_um).max().unwrap_or(0);
        println!("{name}: {} beads, {:.2} mm^3 a travel, up to {widest} um", t.len(), mm3 / 20.0);
        for b in &t {
            assert!((30..250).contains(&b.width_um) && b.length_mm() > 3.0, "{b:?}");
            assert!(b.end[2] <= 0.2001 && b.end[2] > 0.04, "{b:?}");
        }
        (t.len(), mm3)
    };
    // ASA's usual heat with the slicer's usual retraction, and with a longer one.
    assert_eq!(tell("255 C, 0.4 mm back", 255.0, 0.4, 40.0).0, 0);
    assert_eq!(tell("265 C, 0.8 mm back", 265.0, 0.8, 40.0).0, 0);
    let (n, usual) = tell("255 C, no retraction", 255.0, 0.0, 40.0);
    assert!((20..=60).contains(&n), "one to three for each travel, not {n}");
    let (n, hot) = tell("295 C, 0.4 mm back", 295.0, 0.4, 40.0);
    assert!((20..=60).contains(&n), "{n}");
    let (_, both) = tell("295 C, no retraction", 295.0, 0.0, 40.0);
    assert!(both > 1.3 * usual && both > 1.3 * hot, "{usual} {hot} {both}");
    let (_, short) = tell("255 C, no retraction, 12 mm", 255.0, 0.0, 12.0);
    assert!(short < usual);
    // A hop to the next line isn't worth a bead.
    assert_eq!(tell("255 C, no retraction, 2 mm", 255.0, 0.0, 2.0).0, 0);
}

#[test]
fn a_thread_takes_its_plastic_from_the_next_line() {
    let start = |perfect: bool| {
        let mut r = ready_with([50.0, 100.0, 0.2], 255.0, |c| c.perfect = perfect);
        let mut p = plan(&r);
        p.print(80.0, 100.0, 0.45, 0.2, 60.0);
        p.line([120.0, 100.0, 0.2], 0.0, 200.0);
        p.print(150.0, 100.0, 0.45, 0.2, 60.0);
        run(&mut r, p, ADVANCE, None);
        let b = beads(&r);
        let next = b.iter().find(|b| b.kind == kind::UNKNOWN && b.start[0] > 110.0).unwrap();
        let mm3: f64 = b.iter().filter(|b| b.kind == kind::STRING).map(Bead::volume_mm3).sum();
        (next.start[0] as f64, mm3)
    };
    let ((late, thread), (usual, none)) = (start(false), start(true));
    assert_eq!(none, 0.0);
    // A line this size has 0.0814 mm^3 in each mm.
    let missing = (late - usual) * sim_machine::section_mm2(0.45, 0.2);
    assert!(thread > 0.05 && (missing / thread - 1.0).abs() < 0.35, "{missing} {thread}");
}

/// Two blocks, 5 layers high with `gap` mm between them, and lines side by side across it, as a
/// slicer lays a bridge. Returns the lines' beads and their Z.
fn bridge(gap: f64, lines: usize, celsius: f64, fan: f32, perfect: bool) -> (Vec<Bead>, f64) {
    let mut r = ready_with([50.0, 100.0, 0.2], celsius, |c| c.perfect = perfect);
    part_fan(&mut r, fan);
    let mut p = plan(&r);
    let jump = |p: &mut Plan, to: [f64; 3]| {
        p.extrude(-0.8, 30.0);
        p.line(to, 0.0, 200.0);
        p.extrude(0.8, 30.0);
    };
    for layer in 0..5 {
        for from in [50.0, 56.0 + gap] {
            for i in 0..lines + 6 {
                let (y, z) = (98.0 + 0.42 * i as f64, 0.2 + 0.2 * layer as f64);
                jump(&mut p, [from, y, z]);
                p.print(from + 6.0, y, 0.45, 0.2, 80.0);
            }
        }
    }
    for i in 0..lines {
        jump(&mut p, [54.0, 99.0 + 0.42 * i as f64, 1.2]);
        p.print(58.0 + gap, 99.0 + 0.42 * i as f64, 0.45, 0.2, 40.0);
    }
    run(&mut r, p, ADVANCE, SHAPER);
    let total = r.m.plastic();
    let laid: f64 = beads(&r).iter().map(Bead::volume_mm3).sum();
    assert!((laid / total.extruded - 1.0).abs() < 0.01, "{laid} of {total:?}");
    let top = |b: &Bead| match b.kind {
        kind::STRING => false,
        kind::BRIDGE => true,
        _ => b.start[2].max(b.end[2]) > 1.05,
    };
    (beads(&r).into_iter().filter(top).collect(), 1.2)
}

#[test]
fn a_bridge_sags_by_its_length_heat_and_cooling() {
    let sag = |gap: f64, celsius: f64, fan: f32| {
        let (b, z) = bridge(gap, 1, celsius, fan, false);
        let mm = deepest(&b, z);
        println!("{gap} mm at {celsius} C, fan {fan}: {mm:.2} mm in {} beads", b.len());
        // Its ends rest on the blocks.
        let ends = b.iter().filter(|b| b.start[0] < 55.0 || b.end[0] as f64 > 57.0 + gap);
        ends.for_each(|b| assert!(b.start[2] > 1.15 || b.end[2] > 1.15, "{b:?}"));
        // One curve, without a jump.
        for w in b.windows(2) {
            assert!((w[0].end[2] - w[1].start[2]).abs() < 1e-6, "{w:?}");
        }
        assert!(b.len() <= 11);
        mm
    };
    let usual = sag(10.0, 255.0, 1.0);
    assert!((0.1..0.6).contains(&usual), "{usual}");
    assert!(sag(5.0, 255.0, 1.0) < 0.5 * usual);
    assert!(sag(10.0, 255.0, 0.0) > 1.3 * usual);
    assert!(sag(10.0, 290.0, 1.0) > 1.2 * usual);
    let (told, z) = bridge(10.0, 1, 255.0, 1.0, true);
    assert!(deepest(&told, z) < 0.011);
}

#[test]
fn a_bridge_of_many_lines_sags_as_one_sheet() {
    let (b, z) = bridge(12.0, 12, 255.0, 1.0, false);
    let at = |i: usize| {
        let y = 99.0 + 0.42 * i as f32;
        let line: Vec<Bead> = b.iter().filter(|b| (b.start[1] - y).abs() < 0.1).copied().collect();
        deepest(&line, z)
    };
    let all: Vec<f64> = (0..12).map(at).collect();
    println!("{all:.2?}");
    let (least, most) = all.iter().fold((9.0f64, 0.0f64), |(a, b), v| (a.min(*v), b.max(*v)));
    assert!(least > 0.1 && most < 1.6 * least, "{all:?}");
}

#[test]
fn a_steep_overhang_droops_and_a_straight_wall_doesnt() {
    // Each layer's wall is this much farther out.
    let walls = |shift: f64, fan: f32, perfect: bool| {
        let mut r = ready_with([50.0, 100.0, 0.2], 255.0, |c| c.perfect = perfect);
        part_fan(&mut r, fan);
        let mut p = plan(&r);
        for layer in 0..8 {
            let z = 0.2 + 0.2 * layer as f64;
            for wall in 0..3 {
                let y = 100.0 - shift * layer as f64 - 0.42 * wall as f64;
                p.extrude(-0.8, 30.0);
                p.line([50.0, y, z], 0.0, 200.0);
                p.extrude(0.8, 30.0);
                p.print(90.0, y, 0.45, 0.2, 60.0);
            }
        }
        run(&mut r, p, ADVANCE, SHAPER);
        let of = |layer: usize| {
            let z = 0.2 + 0.2 * layer as f64;
            let y = 100.0 - shift * layer as f64 - 0.84;
            let outer = |b: &&Bead| (b.start[1] as f64 - y).abs() < 0.05 && drop(b, z).abs() < 0.19;
            deepest(&beads(&r).iter().filter(outer).copied().collect::<Vec<_>>(), z)
        };
        (1..8).map(of).fold(0.0, f64::max)
    };
    let (steep, cooled, straight) = (walls(0.35, 0.0, false), walls(0.35, 1.0, false), walls(0.0, 0.0, false));
    println!("steep {steep:.3} mm, cooled {cooled:.3}, straight {straight:.3}");
    assert!(steep > 0.04 && steep < 0.19 && cooled < steep, "{steep} {cooled}");
    assert!(straight < 0.003 && walls(0.35, 0.0, true) < 0.003);
}

/// Distance from the outline of `part`: its rounded square, or its hole.
fn off_outer_wall(size: f64, [x, y]: [f64; 2]) -> f64 {
    let (x, y) = ((x - 100.0).abs(), (y - 100.0).abs());
    let (half, r) = (size / 2.0 - 0.21, 4.0);
    let out = [(x - half + r).max(0.0), (y - half + r).max(0.0)];
    let square = (out[0].hypot(out[1]) - r) + (x.max(y) - half + r).min(0.0);
    square.abs().min((x.hypot(y) - 3.21).abs())
}

/// Small part, printed as a slicer would: its walls come out exactly as if plastic did only what
/// it's told, and there are no threads.
#[test]
fn a_normal_prints_outer_walls_dont_change() {
    const SIZE: f64 = 40.0;
    let print = |perfect: bool| {
        let mut r = ready_with([60.0, 60.0, 0.2], 255.0, |c| c.perfect = perfect);
        part_fan(&mut r, 0.5);
        let mut p = plan(&r);
        part(&mut p, 6, SIZE);
        run(&mut r, p, ADVANCE, SHAPER);
        let b = beads(&r);
        let on = |p: [f32; 3]| off_outer_wall(SIZE, [p[0] as f64, p[1] as f64]) < 0.06;
        let middle = |b: &Bead| [0, 1, 2].map(|i| 0.5 * (b.start[i] + b.end[i]));
        let wall = |b: &&Bead| on(b.start) && on(middle(b)) && on(b.end);
        let walls: Vec<Bead> = b.iter().filter(wall).copied().collect();
        (b, walls)
    };
    let ((all, real), (plain, perfect)) = (print(false), print(true));
    let mm = |b: &[Bead]| b.iter().map(Bead::length_mm).sum::<f64>();
    let outline = 6.0 * (4.0 * (SIZE - 0.42) - 8.0 * 4.0 + std::f64::consts::TAU * (4.0 + 3.21));
    println!("{} of {} beads are outer wall, {:.0} mm", real.len(), all.len(), mm(&real));
    assert!((mm(&real) / outline - 1.0).abs() < 0.05, "{} of {outline} mm", mm(&real));
    assert!(real == perfect, "the outer walls differ");
    assert_eq!(all.iter().filter(|b| b.kind == kind::STRING).count(), 0);
    println!("{} beads, {} without the effects", all.len(), plain.len());
    assert!(all.len() < plain.len() + plain.len() / 20);
}

/// Where a point of the print is now.
fn now(m: &Moved, p: [f64; 2]) -> [f64; 2] {
    let (sin, cos) = m.turn.sin_cos();
    [cos * p[0] - sin * p[1] + m.x, sin * p[0] + cos * p[1] + m.y]
}

#[test]
fn a_loose_print_slides_and_later_layers_miss_it() {
    let mut r = ready([60.0, 60.0, 0.2]);
    let mut p = plan(&r);
    part(&mut p, 8, 20.0);
    let path = p.path(ADVANCE, SHAPER);
    let (whole, t0) = (path.seconds(), r.t);
    let half = t0 + (0.5 * whole * 1e9) as u64;
    let mut before = 0;
    r.follow(whole, |t| path.motors(t), |r| {
        if r.t < half {
            before = r.m.beads().snapshot().len();
        } else if !r.m.faults().iter().any(|f| f.on) {
            assert_eq!(r.m.snapshot(r.t).pose.moved, None);
            r.m.set_fault(r.t, "print_loose", true).unwrap();
        }
        false
    });
    r.wait(1.0);
    let s = r.m.snapshot(r.t);
    let m = s.pose.moved.expect("the print should have moved");
    let c = now(&m, [100.0, 100.0]);
    println!("its middle went to {c:.1?}, turned {:.0} degrees", m.turn.to_degrees());
    assert_eq!(m.from, 0);
    assert!((c[0] - 100.0).hypot(c[1] - 100.0) > 1.0);
    let f = s.frame(&r.m.names(), false);
    assert_eq!(f["moved"]["from"], 0);
    assert!((f["moved"]["x"].as_f64().unwrap() - m.x).abs() < 1e-4);
    // The nozzle went on printing the same square, but not in the same place on the print.
    let b = beads(&r);
    let beside = |b: &&Bead| {
        let far = |v: f32| (v as f64 - 100.0).abs() > 10.5;
        far(b.end[0]) || far(b.end[1])
    };
    assert_eq!(b[..before].iter().filter(beside).count(), 0);
    let missed = b[before..].iter().filter(beside).count();
    assert!(missed > 5, "only {missed} of {} beads missed the print", b.len() - before);
    let laid: f64 = b.iter().map(Bead::volume_mm3).sum();
    assert!((laid / r.m.plastic().extruded - 1.0).abs() < 0.02);

    // It stays where it is when the fault is switched off, and goes with the plate's other things.
    r.m.set_fault(r.t, "print_loose", false).unwrap();
    assert_eq!(r.m.snapshot(r.t).pose.moved, Some(m));
    r.m.clear_bed(r.t).unwrap();
    assert_eq!(r.m.snapshot(r.t + 10_000_000).pose.moved, None);
}
