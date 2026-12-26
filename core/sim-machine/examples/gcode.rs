//! Prints the first part of a real G-code file on the example machine, as Klipper would move it, and
//! reports beads, volumes and how fast the machine ran.
//! `cargo run --release -p sim-machine --example gcode -- /w/local/<file> [lines] [perfect]`
//! `perfect`: plastic doesn't seep or sag.

#[path = "../tests/common/mod.rs"]
mod common;

use common::*;
use sim_machine::{kind, Bead};
use sim_types::World;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let text = std::fs::read_to_string(&args[1]).expect("a G-code file");
    let max = args.get(2).and_then(|a| a.parse().ok()).unwrap_or(20_000);

    let word = |line: &str, letter: char| -> Option<f64> {
        line.split_whitespace().skip(1).find_map(|w| w.strip_prefix(letter)?.parse().ok())
    };
    let setting = |line: &str, name: &str| -> Option<f64> {
        line.split_whitespace().find_map(|w| w.strip_prefix(name)?.parse().ok())
    };
    let moves: Vec<&str> = text.lines().filter(|l| l.starts_with("G1 ")).collect();
    let first = |c: char| moves.iter().find_map(|l| word(l, c)).unwrap();
    let start = [first('X'), first('Y'), first('Z')];

    let perfect = args.iter().any(|a| a == "perfect");
    let mut r = Rig::homed(start, |c| {
        c.perfect = perfect;
        c.heat.hotend_start_c = Some(255.0);
        c.heat.nozzle_j_k = 1e9;
        c.heat.core_j_k = 1e9;
        c.heat.toolhead_w = 0.0;
        c.heat.nozzle_to_toolhead = 0.0;
    });
    let fan = r.m.fan_id("hotend_fan").unwrap();
    r.m.fan(0, fan, 1.0);
    r.wait(3600.0);

    let mut p = Plan::new(start, 0.0);
    let (mut speed, mut lines) = (100.0, 0);
    for l in text.lines() {
        if let Some(a) = setting(l, "ACCEL=") {
            p.accel = a;
        }
        if let Some(a) = setting(l, "SQUARE_CORNER_VELOCITY=") {
            p.corner = a;
        }
        if !l.starts_with("G1 ") {
            continue;
        }
        if let Some(f) = word(l, 'F') {
            speed = (f / 60.0f64).min(300.0);
        }
        let at = p.position();
        let to = [
            word(l, 'X').unwrap_or(at[0]),
            word(l, 'Y').unwrap_or(at[1]),
            word(l, 'Z').unwrap_or(at[2]),
        ];
        let e = word(l, 'E').unwrap_or(0.0);
        let only_z = to[0] == at[0] && to[1] == at[1] && to[2] != at[2];
        let limit = if only_z { 15.0 } else if to == at { 25.0 } else { speed };
        p.line(to, e, speed.min(limit));
        lines += (e > 0.0 && to != at) as usize;
        if p.len() >= max {
            break;
        }
    }
    let path = p.path(0.035, Some([49.4, 35.6]));
    let printed = path.seconds();
    r.steps = 0;
    r.follow(printed, |t| path.motors(t), |_| false);
    r.wait(1.0);

    let b: Vec<Bead> = r.m.beads().snapshot().iter().collect();
    let count = |k: u8| b.iter().filter(|b| b.kind == k).count();
    let laid: f64 = b.iter().map(Bead::volume_mm3).sum();
    let total = r.m.plastic();
    println!("{lines} extruding lines, {printed:.0} s of printing, {} steps", r.steps);
    println!(
        "{} beads, {:.2} a line: {} strings, {} bridges, {} blobs, {} under 0.2 mm long",
        b.len(),
        b.len() as f64 / lines as f64,
        count(kind::STRING),
        count(kind::BRIDGE),
        count(kind::PURGE),
        b.iter().filter(|b| b.length_mm() < 0.2 && b.kind != kind::PURGE).count(),
    );
    let mut strings: Vec<f64> =
        b.iter().filter(|b| b.kind == kind::STRING).map(Bead::length_mm).collect();
    strings.sort_by(f64::total_cmp);
    println!(
        "strings: {:.0} mm in all, half of them under {:.1} mm, the longest {:.1}",
        strings.iter().sum::<f64>(),
        strings.get(strings.len() / 2).unwrap_or(&0.0),
        strings.last().unwrap_or(&0.0),
    );
    // How much of the length is far from the width of the line around it.
    let long: Vec<&Bead> = b.iter().filter(|b| b.kind == kind::UNKNOWN).collect();
    let length = |f: &dyn Fn(&[&Bead]) -> bool| -> f64 {
        long.windows(3).filter(|w| f(w)).map(|w| w[1].length_mm()).sum()
    };
    let fat = |w: &[&Bead]| {
        w[1].width_um as f64 > 1.5 * w[0].width_um.max(w[2].width_um) as f64
    };
    println!(
        "{:.2}% of the length is over 1.5 times as wide as both neighbors, in {} beads",
        100.0 * length(&fat) / length(&|_| true),
        long.windows(3).filter(|w| fat(w)).count()
    );
    if let Some(from) = args.get(3).and_then(|a| a.parse::<usize>().ok()) {
        for b in b.iter().skip(from).take(60) {
            println!(
                "  {:8.3} {:8.3} {:6.3} to {:8.3} {:8.3}: {:7.3} long {:4} x {:4} kind {}",
                b.start[0], b.start[1], b.start[2], b.end[0], b.end[1],
                b.length_mm(), b.width_um, b.height_um, b.kind
            );
        }
    }
    println!("extruded {:.2} mm^3, in beads {laid:.2}, held {:.3}", total.extruded, total.held);
    let real = r.spent.as_secs_f64();
    println!(
        "machine: {:.0} ns a step, {:.2}% of real time at {:.0} steps/s",
        1e9 * real / r.steps as f64,
        100.0 * real / printed,
        r.steps as f64 / printed
    );
}
