//! Walls that lean outward: how round their lines get, and how far they droop. The change from a
//! squeezed line to a strand is a judgment, so these check that it's gradual, and the same
//! wherever the wall stands and whichever way it runs.

mod common;

use common::prints::*;
use common::*;
use sim_machine::{kind, Bead};
use std::f64::consts::TAU;

const LAYER: f64 = 0.25;
const WIDTH: f64 = 0.45;
/// What a line of this size is as a strand in the air.
const STRAND_UM: u16 = 355;

fn beads_above(r: &Rig, layers: f64) -> Vec<Bead> {
    let on_wall = |b: &Bead| b.kind != kind::STRING && b.start[2] as f64 > layers * LAYER + 0.05;
    beads(r).into_iter().filter(on_wall).collect()
}

/// To the next layer, without plastic.
fn jump(p: &mut Plan, to: [f64; 3]) {
    let [x, y, _] = p.position();
    p.extrude(-0.8, 30.0);
    p.line([x, y, to[2]], 0.0, 15.0);
    p.line(to, 0.0, 200.0);
    p.extrude(0.8, 30.0);
}

/// A wall one line thick and 30 mm long that runs in the direction `turned` and leans out by
/// `angle` degrees. Returns the middles of its lines, without the lowest three layers.
fn wall(angle: f64, turned: f64, at: f64, perfect: bool) -> Vec<Bead> {
    const LONG: f64 = 30.0;
    let (sin, cos) = turned.to_radians().sin_cos();
    let out = LAYER * angle.to_radians().tan();
    let point = |along: f64, layer: usize| {
        let off = at + out * layer as f64;
        [120.0 + along * cos - off * sin, 120.0 + along * sin + off * cos, LAYER * (layer + 1) as f64]
    };
    let mut r = ready_with(point(0.0, 0), 255.0, |c| c.perfect = perfect);
    let mut p = plan(&r);
    for layer in 0..16 {
        let ends = if layer % 2 == 0 { [0.0, LONG] } else { [LONG, 0.0] };
        jump(&mut p, point(ends[0], layer));
        let to = point(ends[1], layer);
        p.print(to[0], to[1], WIDTH, LAYER, 60.0);
    }
    run(&mut r, p, ADVANCE, None);
    beads_above(&r, 3.0).into_iter().filter(|b| b.length_mm() > 3.0).collect()
}

fn height_um(beads: &[Bead]) -> (u16, u16, f64) {
    let mm: f64 = beads.iter().map(Bead::length_mm).sum();
    let mean = beads.iter().map(|b| b.height_um as f64 * b.length_mm()).sum::<f64>() / mm;
    let all = beads.iter().map(|b| b.height_um);
    (all.clone().min().unwrap(), all.max().unwrap(), mean)
}

#[test]
fn a_leaning_wall_gets_rounder_bit_by_bit() {
    let mut before = 0.0;
    for angle in [0.0, 20.0, 40.0, 45.0, 50.0, 55.0, 60.0, 65.0, 70.0, 75.0] {
        // At several places on the map's grid, along it and across it.
        let mut all = Vec::new();
        for (turned, at) in [(0.0, 0.0), (0.0, 0.11), (90.0, 0.06), (30.0, 0.0), (45.0, 0.17)] {
            let b = wall(angle, turned, at, true);
            assert!(b.len() >= 12, "{angle}: {b:?}");
            all.extend(b);
        }
        let (least, most, mean) = height_um(&all);
        let strands = all.iter().filter(|b| b.height_um + 8 >= STRAND_UM).count();
        let hangs = 100.0 * strands as f64 / all.len() as f64;
        println!("{angle} degrees: {least} to {most} um tall, {hangs:.0}% are strands");
        // The same everywhere. It used to depend on the grid: from 40 to 60 degrees some lines
        // were strands and others weren't.
        assert!(most - least <= 25, "{angle}: {least} to {most}");
        // The Z motors move in steps of 2.5 um.
        assert!(mean >= before - 4.0, "{angle}: {mean} after {before}");
        before = mean;
        match angle {
            0.0..=40.0 => assert!(least >= 244 && most <= 256, "{angle}: {least} to {most}"),
            45.0..=60.0 => assert!(most < 310 && hangs == 0.0, "{angle}: {most}"),
            70.0..=75.0 => assert!(hangs == 100.0, "{angle}: {hangs}"),
            _ => (),
        }
    }
}

/// A slanted tube of short straight lines: how far each layer sticks out over the one below goes
/// from nothing to `out` and back twice around it, on the outside and then on the inside. Without
/// the lines near the seam.
fn tube(out: f64, perfect: bool) -> Vec<Bead> {
    const LINES: usize = 120;
    let point = |i: usize, layer: usize| {
        let a = i as f64 / LINES as f64 * TAU;
        [120.0 + out * layer as f64 + 20.0 * a.cos(), 120.0 + 20.0 * a.sin(), LAYER * (layer + 1) as f64]
    };
    let mut r = ready_with(point(0, 0), 255.0, |c| c.perfect = perfect);
    let mut p = plan(&r);
    for layer in 0..12 {
        jump(&mut p, point(0, layer));
        for i in 1..=LINES {
            let to = point(i, layer);
            p.print(to[0], to[1], WIDTH, LAYER, 60.0);
        }
    }
    run(&mut r, p, ADVANCE, None);
    let near_seam = |b: &Bead| [b.start, b.end].iter().any(|p| (p[1] - 120.0).abs() < 3.0 && p[0] > 122.0);
    beads_above(&r, 4.0).into_iter().filter(|b| !near_seam(b)).collect()
}

#[test]
fn a_curved_wall_changes_without_jumps() {
    for (out, degrees) in [(0.2, 39.0), (0.3, 50.0), (0.4, 58.0), (0.5, 63.0)] {
        for perfect in [true, false] {
            let b = tube(out, perfect);
            let (mut taller, mut lower) = (0, 0.0f32);
            for w in b.windows(2).filter(|w| w[0].end[..2] == w[1].start[..2]) {
                taller = taller.max(w[0].height_um.abs_diff(w[1].height_um));
                lower = lower.max((w[0].end[2] - w[1].start[2]).abs());
            }
            let (least, most, _) = height_um(&b);
            // Below the layer it belongs to.
            let below = |z: f32| (z / 0.25 - 0.01).ceil() * 0.25 - z;
            let droop = b.iter().map(|b| below(b.end[2])).fold(0.0, f32::max);
            println!(
                "up to {degrees} degrees, perfect {perfect}: {} beads of {least} to {most} um; \
                 from one to the next up to {taller} um taller, {lower:.3} mm lower; \
                 droops {droop:.3} mm",
                b.len()
            );
            // It used to be up to 105 um taller and 0.1 mm lower, from one to the next and back.
            assert!(least >= 240, "{least}");
            let expected = if perfect || out < 0.3 { 0.0..=0.001 } else { 0.03..=0.12 };
            assert!(expected.contains(&droop), "{degrees}: {droop} mm");
            assert!(taller <= 35, "{degrees}: a jump of {taller} um");
            assert!(lower <= if perfect { 0.001 } else { 0.03 }, "{degrees}: a jump of {lower} mm");
        }
    }
}

#[test]
fn a_leaning_wall_droops_bit_by_bit() {
    let mut before = 0.0;
    for angle in [30.0, 45.0, 50.0, 55.0, 60.0, 65.0] {
        let b = wall(angle, 30.0, 0.0, false);
        let z = |b: &Bead| b.start[2].min(b.end[2]) as f64;
        let droop = b.iter().map(|b| (z(b) / LAYER).ceil() * LAYER - z(b)).fold(0.0, f64::max);
        println!("{angle} degrees: {droop:.3} mm");
        assert!(droop >= before - 0.002 && droop < 0.12, "{angle}: {droop} after {before}");
        assert!(angle > 40.0 || droop < 0.002, "{droop}");
        before = droop;
    }
    assert!(before > 0.05, "{before}");
}
