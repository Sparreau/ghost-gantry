//! Prints G-code on the simulated machine, and compares each bead's type with the move that was
//! being made while it was laid. The matcher never sees that move or its time.

use super::rig::{Path, Plan, Rig, E, FILAMENT_MM2};
use super::*;
use sim_machine::MachineConfig;
use sim_types::{Ns, World};
use std::collections::BTreeMap;
use std::fmt::Write;

const SHAPER: Option<[f64; 2]> = Some([49.4, 35.6]);
const ADVANCE: f64 = 0.035;
const FRAME: Ns = 16_000_000;
const POLL: Ns = 250_000_000;

/// The nozzle held at 255 C, so only the plastic is under test.
fn hot(at: [f64; 3]) -> Rig {
    let mut r = Rig::homed(at, |c: &mut MachineConfig| {
        c.heat.hotend_start_c = Some(255.0);
        (c.heat.nozzle_j_k, c.heat.core_j_k) = (1e9, 1e9);
        (c.heat.room_c, c.heat.toolhead_w) = (25.0, 0.0);
        (c.heat.toolhead_j_k, c.heat.toolhead_loss_w_k) = (1.0, 0.0);
        (c.heat.toolhead_fan_loss_w_k, c.heat.nozzle_to_toolhead) = (1.0, 0.0);
        c.filament.length_mm = 1e6;
    });
    let fan = r.m.fan_id("hotend_fan").unwrap();
    r.m.fan(0, fan, 1.0);
    r.wait(1.0);
    r
}

#[derive(Clone, Copy)]
struct Setup {
    /// Seconds between Klipper reading a move and making it.
    lead: f64,
    /// Everything is printed this far to the side, as after imperfect homing.
    offset: [f64; 2],
    /// The belts slip by this much, this far through the print.
    slip: Option<(f64, [f64; 2])>,
    /// Klipper skips the object with this number.
    skip: Option<u32>,
    /// Filament missing from the nozzle at the start, mm.
    empty: f64,
}

const USUAL: Setup = Setup { lead: 2.0, offset: [0.0; 2], slip: None, skip: None, empty: 0.0 };

#[derive(Default)]
struct Report {
    beads: usize,
    mm: f64,
    /// Beads whose type isn't that of the moves which laid most of them, and their length, by
    /// (moves', bead's).
    wrong: BTreeMap<(u8, u8), (usize, f64)>,
    /// All the length that has the wrong type. A bead can be laid by moves of two types.
    wrong_mm: f64,
    /// Wrong beads that were laid by moves of one type, so there's no excuse.
    plainly_wrong: usize,
    spent: std::time::Duration,
    kinds: BTreeMap<u8, usize>,
    counts: Counts,
    /// Strings and blobs, which the machine names itself, and beads whose move wasn't found.
    others: usize,
    unsure: usize,
}

impl Report {
    fn wrong(&self) -> usize {
        self.wrong.values().map(|w| w.0).sum()
    }

    fn share(&self) -> f64 {
        self.wrong() as f64 / self.beads as f64
    }

    fn print(&self, name: &str) {
        println!(
            "{name}: {} beads, {} wrong ({:.3}%), {} of them laid by moves of one type; {:.0} mm, \
             {:.3}% of it wrong; {} strings and blobs, {} without a known move; {:.1} us a bead\n  \
             {:?}\n  beads by type: {:?}",
            self.beads,
            self.wrong(),
            100.0 * self.share(),
            self.plainly_wrong,
            self.mm,
            100.0 * self.wrong_mm / self.mm,
            self.others,
            self.unsure,
            self.spent.as_secs_f64() * 1e6 / (self.beads + self.others) as f64,
            self.counts,
            self.kinds
        );
        for ((want, got), (n, mm)) in &self.wrong {
            println!("  {want} shown as {got}: {n} beads, {mm:.1} mm");
        }
    }
}

struct Move {
    kind: u8,
    lays: bool,
    at_byte: usize,
}

/// Reads G-code a second way, for the machine. Only what the test files use.
fn plan(text: &str, r: &Rig, skip: Option<u32>) -> (Plan, Vec<Move>) {
    let start = r.position();
    let mut plan = Plan::new(start, r.motor_mm(E));
    let (mut at, mut speed, mut kind, mut skipping) = (start, 100.0, 0, false);
    let (mut moves, mut at_byte) = (Vec::new(), 0);
    for line in text.split_inclusive('\n') {
        at_byte += line.len();
        let line = line.trim_end();
        if let Some(name) = line.strip_prefix(";TYPE:") {
            kind = kind_of(name);
        } else if let Some(rest) = line.strip_prefix("SET_VELOCITY_LIMIT ") {
            let accel = rest.split(' ').find_map(|w| w.strip_prefix("ACCEL="));
            plan.accel = accel.map_or(plan.accel, |a| a.parse().unwrap());
        } else if let Some(n) = line.strip_prefix("EXCLUDE_OBJECT_START NAME=") {
            skipping = skip.is_some_and(|s| n == s.to_string());
        } else if line.starts_with("EXCLUDE_OBJECT_END") {
            skipping = false;
        } else if let Some(rest) = line.strip_prefix("G1 ") {
            let mut e = 0.0;
            for w in rest.split(';').next().unwrap().split_ascii_whitespace() {
                let v: f64 = w[1..].parse().unwrap();
                match &w[..1] {
                    "X" => at[0] = v,
                    "Y" => at[1] = v,
                    "Z" => at[2] = v,
                    "E" => e = v,
                    "F" => speed = v / 60.0,
                    _ => panic!("{line}"),
                }
            }
            if skipping {
                continue;
            }
            let (n, from) = (plan.len(), plan.position());
            plan.line(at, e, speed);
            if plan.len() > n {
                let lays = e > 0.0 && (from[0] != at[0] || from[1] != at[1]);
                moves.push(Move { kind, lays, at_byte });
            }
        }
    }
    (plan, moves)
}

/// The simulated Klipper's side: what it has read, and the file.
struct Reading<'a> {
    text: &'a str,
    follower: Follower,
    types: LineTypes,
    /// The last poll's news, which takes a moment to arrive.
    late: Vec<News>,
    /// Beads, their types, and when they were finished.
    labeled: Vec<(Bead, u8, Ns)>,
    spent: std::time::Duration,
}

impl Reading<'_> {
    fn poll(&mut self, position: usize, active: bool) {
        self.late.drain(..).for_each(|n| self.types.hear(n));
        let (size, position) = (self.text.len() as u64, position as u64);
        let job = Job { file: "a.gcode".into(), size, position, active };
        let mut tell = |n| self.late.push(n);
        self.follower.update(&job, &mut tell);
        while let Some((from, to)) = self.follower.wanted(&job) {
            self.follower.read(&self.text.as_bytes()[from as usize..to as usize], &mut tell);
        }
    }

    fn label(&mut self, r: &mut Rig) {
        r.m.snapshot(r.t);
        let beads = r.m.beads().snapshot();
        for i in self.labeled.len()..beads.len() {
            let bead = beads.get(i).unwrap();
            let clock = std::time::Instant::now();
            let kind = self.types.label(&r.m.bead_as_asked(i, bead));
            self.spent += clock.elapsed();
            self.labeled.push((bead, kind, r.t));
        }
    }
}

/// Prints `text`. `before` makes the moves of a macro, which aren't in the file.
fn print(text: &str, before: impl Fn(&mut Plan), s: Setup) -> Report {
    let mut r = hot([20.0, 20.0, 5.0]);
    let (follower, types) = (Follower::new(), LineTypes::default());
    let mut reading = Reading { text, follower, types, late: vec![], labeled: vec![], spent: Default::default() };
    reading.poll(0, true);
    reading.poll(0, true);
    let mut macro_moves = Plan::new(r.position(), r.motor_mm(E));
    before(&mut macro_moves);
    if macro_moves.len() > 0 {
        let path = macro_moves.path(ADVANCE, SHAPER);
        r.follow(path.seconds(), |t| path.motors(t), |_| false);
        r.wait(0.5);
    }
    if s.empty > 0.0 {
        let mut p = Plan::new(r.position(), r.motor_mm(E));
        p.extrude(-s.empty, 5.0);
        let path = p.path(0.0, None);
        r.follow(path.seconds(), |t| path.motors(t), |_| false);
        r.wait(0.5);
    }
    reading.label(&mut r);
    let purged = reading.labeled.len();

    if s.offset != [0.0; 2] {
        // Klipper believes it hasn't moved
        let at = r.position();
        r.go([at[0] + s.offset[0], at[1] + s.offset[1], at[2]], 50.0, 1000.0);
        r.set_position(at);
    }
    let (plan, moves) = plan(text, &r, s.skip);
    let path = plan.path(ADVANCE, SHAPER);
    let (t0, seconds) = (r.t, path.seconds());
    let since = |t: Ns| (t - t0) as f64 * 1e-9;
    let shift = |t: f64| match s.slip {
        // Over half a second, as the motors can't jump
        Some((part, by)) => by.map(|mm| mm * (2.0 * (t - part * seconds)).clamp(0.0, 1.0)),
        None => [0.0; 2],
    };
    let motors = |t: f64| {
        let (mut m, [x, y]) = (path.motors(t), shift(t));
        (m[0], m[1]) = (m[0] + x + y, m[1] + x - y);
        m
    };
    let (mut next, mut next_poll) = (r.t, r.t);
    r.follow(seconds, motors, |r| {
        if r.t >= next_poll {
            next_poll = r.t + POLL;
            let read = since(r.t) + s.lead;
            reading.poll(moves[path.move_at(read)].at_byte, read < seconds);
        }
        if r.t >= next {
            next = r.t + FRAME;
            reading.label(r);
        }
        false
    });
    r.wait(1.0);
    reading.label(&mut r);

    let (counts, spent) = (reading.types.counts, reading.spent);
    let mut out = Report { counts, spent, ..Report::default() };
    let xy = |t: f64| {
        let m = motors(t);
        [0.5 * (m[0] + m[1]) + s.offset[0], 0.5 * (m[0] - m[1]) + s.offset[1]]
    };
    for (i, (bead, got, t)) in reading.labeled.iter().enumerate() {
        if bead.kind == kind::STRING || bead.kind == kind::PURGE {
            out.others += 1;
            continue;
        }
        let shares = if i < purged {
            Some(only(kind::PURGE))
        } else {
            moves_of(bead, since(*t), &xy, &path, &moves)
        };
        let Some(shares) = shares else {
            out.unsure += 1;
            continue;
        };
        let want = (0..16).max_by(|&a, &b| shares[a].total_cmp(&shares[b])).unwrap() as u8;
        out.beads += 1;
        out.mm += bead.length_mm();
        out.wrong_mm += bead.length_mm() * (1.0 - shares[*got as usize]);
        *out.kinds.entry(want).or_default() += 1;
        if want != *got {
            out.plainly_wrong += (shares[want as usize] > 0.9) as usize;
            let w = out.wrong.entry((want, *got)).or_default();
            *w = (w.0 + 1, w.1 + bead.length_mm());
        }
    }
    assert!(out.beads > 0 && out.unsure * 50 < out.beads, "{} of {}", out.unsure, out.beads);
    out
}

fn only(kind: u8) -> [f64; 16] {
    std::array::from_fn(|k| if k == kind as usize { 1.0 } else { 0.0 })
}

/// How much of this bead was laid by moves of each type. Goes back in time from when the bead was
/// finished, to when the nozzle was at its end, and then at its start.
fn moves_of(
    bead: &Bead,
    t: f64,
    xy: &impl Fn(f64) -> [f64; 2],
    path: &Path,
    moves: &[Move],
) -> Option<[f64; 16]> {
    const DT: f64 = 0.0005;
    let far = |p: [f32; 3], t: f64| {
        let q = xy(t);
        (q[0] - p[0] as f64).hypot(q[1] - p[1] as f64)
    };
    let back = |p: [f32; 3], from: f64, seconds: f64| {
        let mut t = from;
        while t > (from - seconds).max(0.0) {
            let d = far(p, t);
            if d < 0.15 && far(p, t - DT) > d {
                return Some(t);
            }
            t -= DT;
        }
        None
    };
    let end = back(bead.end, t, 5.0)?;
    let start = back(bead.start, end - DT, 60.0)?;
    let mut votes = [0.0; 16];
    let (mut t, mut last) = (start, xy(start));
    while t < end {
        t += DT;
        let (p, m) = (xy(t), &moves[path.move_at(t)]);
        if m.lays {
            votes[m.kind as usize] += (p[0] - last[0]).hypot(p[1] - last[1]);
        }
        last = p;
    }
    let sum: f64 = votes.iter().sum();
    if sum > 0.0 {
        return Some(votes.map(|v| v / sum));
    }
    // Laid while lifting or traveling: the last of the plastic from the line before
    moves[..=path.move_at(start)].iter().rfind(|m| m.lays).map(|m| only(m.kind))
}

// ---- A small print with everything in it ----

struct Slicer {
    text: String,
    at: [f64; 2],
}

impl Slicer {
    fn travel(&mut self, [x, y]: [f64; 2]) {
        let far = (x - self.at[0]).hypot(y - self.at[1]) > 1.0;
        if far {
            self.text += "G1 E-.4 F1800\n";
        }
        writeln!(self.text, "G1 X{x:.3} Y{y:.3} F18000").unwrap();
        if far {
            self.text += "G1 E.4 F1800\n";
        }
        self.at = [x, y];
    }

    fn line(&mut self, [x, y]: [f64; 2]) {
        let e = (x - self.at[0]).hypot(y - self.at[1]) * sim_machine::section_mm2(0.42, 0.2)
            / FILAMENT_MM2;
        writeln!(self.text, "G1 X{x:.3} Y{y:.3} E{e:.5}").unwrap();
        self.at = [x, y];
    }

    fn kind(&mut self, name: &str) {
        writeln!(self.text, ";TYPE:{name}\n;WIDTH:0.42").unwrap();
    }

    fn speed(&mut self, mm_s: u32) {
        writeln!(self.text, "G1 F{}", mm_s * 60).unwrap();
    }

    fn ring(&mut self, [x, y]: [f64; 2], half: [f64; 2], radius: f64, mm_s: u32) {
        let mut points = Vec::new();
        let corners = [[1.0, 1.0], [-1.0, 1.0], [-1.0, -1.0], [1.0, -1.0]];
        for (corner, [sx, sy]) in corners.into_iter().enumerate() {
            for k in 0..=6 {
                let a = (corner as f64 + k as f64 / 6.0) * std::f64::consts::FRAC_PI_2;
                let c = [x + sx * (half[0] - radius), y + sy * (half[1] - radius)];
                points.push([c[0] + radius * a.cos(), c[1] + radius * a.sin()]);
            }
        }
        points.push(points[0]);
        self.travel(points[0]);
        self.speed(mm_s);
        points[1..].iter().for_each(|p| self.line(*p));
    }

    fn fill(&mut self, [x, y]: [f64; 2], half: [f64; 2], gap: f64, across: bool, mm_s: u32) {
        let turn = |u: f64, v: f64| if across { [x + v, y + u] } else { [x + u, y + v] };
        let half = if across { [half[1], half[0]] } else { half };
        let (mut u, mut v) = (0.2 - half[0], half[1]);
        while u < half[0] {
            self.travel(turn(u, -v));
            self.speed(mm_s);
            self.line(turn(u, v));
            (u, v) = (u + gap, -v);
        }
    }
}

/// Two blocks with walls, fills, a support, and a wall that changes type halfway along a straight
/// side, printed one after the other on each layer.
fn blocks(layers: usize) -> String {
    let mut s = Slicer { text: "G90\nM83\nSET_VELOCITY_LIMIT ACCEL=5000\n".into(), at: [0.0; 2] };
    for layer in 0..layers {
        writeln!(s.text, ";LAYER_CHANGE\nG1 Z{:.2} F900", 0.2 * (layer + 1) as f64).unwrap();
        if layer == 0 {
            s.kind("Skirt");
            s.ring([100.0, 100.0], [30.0, 26.0], 3.0, 80);
        }
        for (n, at) in [[85.0, 100.0], [115.0, 100.0]].into_iter().enumerate() {
            writeln!(s.text, "EXCLUDE_OBJECT_START NAME={n}").unwrap();
            let inset = |d: f64| [10.0 - d, 14.0 - d];
            s.kind("Inner wall");
            s.ring(at, inset(0.63), 2.0, 150);
            s.kind("Outer wall");
            s.ring(at, inset(0.21), 2.42, 100);
            s.travel([at[0] - 8.0, at[1] - 16.0]);
            s.speed(100);
            s.line([at[0], at[1] - 16.0]);
            s.kind("Overhang wall");
            s.line([at[0] + 8.0, at[1] - 16.0]);
            let (name, mm_s, gap) = match layer {
                0 => ("Bottom surface", 80, 0.42),
                l if l + 1 == layers => ("Top surface", 100, 0.42),
                l if l + 2 == layers => ("Internal solid infill", 150, 0.42),
                _ => ("Sparse infill", 200, 2.5),
            };
            s.kind(name);
            s.fill(at, inset(1.05), gap, layer % 2 == 0, mm_s);
            s.kind("Support");
            s.fill([at[0], at[1] + 18.0], [6.0, 2.0], 1.5, false, 120);
            s.text += "EXCLUDE_OBJECT_END\n";
        }
    }
    s.text
}

fn purge_line(p: &mut Plan) {
    p.line([10.0, 30.0, 0.3], 0.0, 200.0);
    p.extrude(5.0, 5.0);
    p.print(10.0, 90.0, 0.6, 0.3, 40.0);
    p.print(10.6, 90.0, 0.6, 0.3, 40.0);
    p.print(10.6, 30.0, 0.6, 0.3, 40.0);
    p.extrude(-0.4, 30.0);
    p.line([20.0, 30.0, 1.0], 0.0, 200.0);
    p.extrude(0.4, 30.0);
}

#[test]
fn beads_get_the_type_of_the_move_that_laid_them() {
    let r = print(&blocks(6), purge_line, USUAL);
    r.print("blocks");
    for kind in [1, 2, 3, 4, 5, 7, 8, 10, 11] {
        assert!(r.kinds.contains_key(&kind), "no beads of type {kind} were printed");
    }
    // A bead that runs on from an outer wall into an overhang has to have one of the two types
    assert!(r.plainly_wrong * 500 < r.beads && r.wrong_mm < 0.01 * r.mm);
}

#[test]
fn a_printer_that_is_a_little_off_and_a_short_lead_are_fine() {
    let r = print(&blocks(4), |_| (), Setup { lead: 0.3, offset: [0.06, -0.05], ..USUAL });
    r.print("0.08 mm off, 0.3 s ahead");
    assert!(r.plainly_wrong * 500 < r.beads && r.wrong_mm < 0.01 * r.mm);
}

#[test]
fn an_empty_nozzle_at_the_start_is_no_problem() {
    // The PRINT_START here pulls back 1 mm, and the file doesn't push it out again
    let r = print(&blocks(2), purge_line, Setup { empty: 3.0, ..USUAL });
    r.print("3 mm of filament missing");
    assert!(r.plainly_wrong * 500 < r.beads && r.wrong_mm < 0.01 * r.mm);
}

#[test]
fn after_a_shifted_layer_beads_get_the_type_at_their_place_in_the_file() {
    let r = print(&blocks(6), |_| (), Setup { slip: Some((0.4, [3.0, 1.7])), ..USUAL });
    r.print("shifted by 3.4 mm");
    assert!(r.counts.by_place > 100, "the shift was missed");
    assert!(r.share() < 0.15);
}

#[test]
fn an_excluded_object_is_skipped() {
    let r = print(&blocks(6), |_| (), Setup { skip: Some(0), ..USUAL });
    r.print("without the first object");
    assert!(r.share() < 0.05);
}

/// A real file: `DW_GCODE=<file> DW_LAYERS=<first>:<count> cargo test --release real_file --
/// --ignored --nocapture`. The layers are moved down to the bed.
#[test]
#[ignore = "needs a sliced file"]
fn real_file() {
    let file = std::env::var("DW_GCODE").expect("DW_GCODE says which file");
    let text = std::fs::read_to_string(&file).unwrap();
    let layers = std::env::var("DW_LAYERS").unwrap_or("0:3".into());
    let (first, count) = layers.split_once(':').unwrap();
    let (first, count): (usize, usize) = (first.parse().unwrap(), count.parse().unwrap());
    let starts: Vec<usize> = text.match_indices(";LAYER_CHANGE").map(|(i, _)| i).collect();
    let end = starts.get(first + count).copied().unwrap_or(text.len());
    let mut part = String::from("G90\nM83\nSET_VELOCITY_LIMIT ACCEL=5000\n");
    let mut down = None;
    for line in text[starts[first]..end].lines() {
        match line.strip_prefix("G1 Z").and_then(|z| z.split_once(' ')) {
            Some((z, rest)) => {
                let z: f64 = z.parse().unwrap();
                let down = *down.get_or_insert(if first == 0 { 0.0 } else { z - 0.25 });
                writeln!(part, "G1 Z{:.3} {rest}", z - down).unwrap();
            }
            None => part.extend([line, "\n"]),
        }
    }
    let clock = std::time::Instant::now();
    let r = print(&part, purge_line, USUAL);
    r.print(&format!("{file}, layers {layers}"));
    println!("took {:.0} s", clock.elapsed().as_secs_f64());
}

// ---- Reading the file ----

fn lines_of(text: &str, piece: usize) -> Vec<Line> {
    let (mut g, mut out) = (Gcode::new(), Vec::new());
    text.as_bytes().chunks(piece).for_each(|c| g.read(c, &mut out));
    out
}

#[test]
fn reads_moves_and_types_in_pieces_of_any_size() {
    let text = "G1 X5 E1\nG1 X0 Y0 Z.2 F900 ; go\n;TYPE:Outer wall\nG1 X10 E1\nG1 X11 E3\n\
                G92 E0\nM83\nG1 E-.5\nG1 E.5\n;TYPE:Top surface\r\nG1 Y10 E2\r\nG91\nG1 X-5 E1\n\
                G90\n; FEATURE: Support\nG1 X0 Y0 E1\nG0 X9\n";
    let want = [
        // The same absolute number as before feeds nothing, so `X10 E1` isn't a line
        (1, [11.0, 0.0, 0.2], 2.0),
        (10, [11.0, 10.0, 0.2], 2.0),
        (10, [6.0, 10.0, 0.2], 1.0),
        (5, [0.0, 0.0, 0.2], 1.0),
    ];
    for piece in [1, 7, 1000] {
        let got = lines_of(text, piece);
        assert!(got[0].a[0].is_nan(), "a line from an unknown place");
        assert_eq!(got.len(), 1 + want.len(), "{got:?}");
        for (l, (kind, end, mm)) in got[1..].iter().zip(want) {
            assert_eq!((l.kind, l.b), (kind, end));
            assert!((l.volume - mm * FILAMENT_MM2).abs() < 1e-9);
        }
        assert!((got[4].before - 6.0 * FILAMENT_MM2).abs() < 1e-9);
    }
}

#[test]
fn arcs_stay_on_their_circle() {
    let text = "M83\nG1 X10 Y0 Z1\nG3 X-10 Y0 I-10 J0 E3\nG2 X10 Y0 I10 J0 E3\nG2 I-10 J0 E6\n";
    let got = lines_of(text, 99);
    assert_eq!(got.len(), 32 + 32 + 63);
    assert!(got.iter().all(|l| (l.b[0].hypot(l.b[1]) - 10.0).abs() < 1e-6));
    // Over the top, back the same way, then all the way round
    assert!(got[..31].iter().chain(&got[32..63]).all(|l| l.b[1] > 0.0));
    let last = got.last().unwrap();
    assert!((last.before + last.volume - 12.0 * FILAMENT_MM2).abs() < 1e-9);
    assert!((last.b[0] - 10.0).abs() < 1e-9);
}

#[test]
fn slicers_names_are_known() {
    for (names, want) in [
        ("Outer wall|External perimeter|Thin wall", 1),
        ("Inner wall|Internal perimeter|Perimeter", 2),
        ("Internal solid infill|Solid infill|Bottom surface|Gap infill|Gap fill", 3),
        ("Sparse infill|Internal infill", 4),
        ("Support|Support interface|Support material|Support material interface", 5),
        ("Bridge|Internal Bridge|Bridge infill|Internal bridge infill", 6),
        ("Skirt|Brim|Skirt/Brim", 7),
        ("Custom|Prime tower|Wipe tower", 8),
        ("Top surface|Top solid infill|Ironing", 10),
        ("Overhang wall|Overhang perimeter", 11),
        ("Something new", 0),
    ] {
        names.split('|').for_each(|n| assert_eq!(kind_of(n), want, "{n}"));
    }
}

#[test]
fn reads_only_as_far_as_klipper_and_starts_again_with_each_print() {
    let (mut news, mut f) = (Vec::new(), Follower::new());
    let text = format!("{};TYPE:Custom\nG1 X1 Y1 Z1\nG1 X9 E1\nG1 X1 E9\n", "; heat\n".repeat(100));
    let job = Job { file: "x.gcode".into(), size: text.len() as u64, position: 0, active: true };
    let first = text.find("G1 X9 E1\n").unwrap() + 9;
    for (position, want) in [(0, false), (0, false), (first - 1, false), (first, true)] {
        let job = Job { position: position as u64, ..job.clone() };
        f.update(&job, &mut |n| news.push(n));
        assert!(matches!(news.pop(), Some(News::Now { reached, .. }) if reached == want));
        if let Some((from, to)) = f.wanted(&job) {
            f.read(&text.as_bytes()[from as usize..to as usize], &mut |_| ());
        }
    }

    let mut f = Follower::new();
    let mut files = 0;
    let mut step = |position: u64, active: bool| {
        let job = Job { file: "a b.gcode".into(), size: 1_000_000, position, active };
        f.update(&job, &mut |n| files += matches!(n, News::NewFile) as u32);
        let wanted = f.wanted(&job);
        if let Some((from, to)) = wanted {
            f.read(&vec![b'\n'; (to - from) as usize], &mut |_| ());
        }
        (wanted, files)
    };
    const A: u64 = AHEAD_BYTES;
    assert_eq!(step(0, false), (None, 0));
    assert_eq!(step(0, true), (Some((0, A)), 1));
    assert_eq!(step(0, true), (None, 1));
    assert_eq!(step(5000, true), (Some((A, A + 5000)), 1));
    assert_eq!(step(990_000, true), (Some((A + 5000, 1_000_000)), 1));
    // Done: Klipper forgets its position. Then the same file again
    assert_eq!(step(0, false), (None, 1));
    assert_eq!(step(100, true), (Some((0, A + 100)), 2));
}

#[test]
fn beads_laid_when_nothing_prints_are_left_alone() {
    let mut types = LineTypes::default();
    let bead = Bead { end: [9.0, 0.0, 0.2], width_um: 450, height_um: 200, ..Bead::default() };
    assert_eq!(types.label(&bead), kind::UNKNOWN);
    types.hear(News::NewFile);
    types.hear(News::Now { active: true, reached: false });
    let string = Bead { kind: kind::STRING, ..bead };
    assert_eq!((types.label(&bead), types.label(&string)), (kind::PURGE, kind::STRING));
    for _ in 0..DRAINED_POLLS {
        types.hear(News::Now { active: false, reached: false });
    }
    assert!(types.is_over());
    assert_eq!(types.label(&bead), kind::UNKNOWN);
}
