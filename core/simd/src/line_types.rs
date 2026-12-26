//! What each bead is part of: a wall, infill, support. Only the slicer knows, and it says so in
//! comments that Klipper skips, so this reads the print's file a little ahead of Klipper and finds
//! the line that each finished bead lies on. See "Where `kind` comes from" in
//! `docs/architecture.md`.

use sim_machine::{kind, Bead};
use std::collections::VecDeque;
use std::f64::consts::{FRAC_PI_4, TAU};

const FILAMENT_MM2: f64 = FRAC_PI_4 * 1.75 * 1.75;
/// Read this far past Klipper, to have a line before its bead is finished.
const AHEAD_BYTES: u64 = 64 * 1024;
const MOST_BYTES: u64 = 1024 * 1024;
/// Klipper has moved everything it had read by this many polls later.
const DRAINED_POLLS: u32 = 20;

/// The slicer's name for a line type. PrusaSlicer, SuperSlicer, OrcaSlicer and Cura.
fn kind_of(name: &str) -> u8 {
    match name.trim().to_ascii_lowercase().as_str() {
        "outer wall" | "external perimeter" | "thin wall" | "wall-outer" => kind::OUTER_WALL,
        "inner wall" | "perimeter" | "internal perimeter" | "wall-inner" => kind::INNER_WALL,
        "overhang wall" | "overhang perimeter" => kind::OVERHANG_WALL,
        "internal solid infill" | "solid infill" | "bottom surface" | "gap infill" | "gap fill"
        | "floating vertical shell" | "skin" => kind::SOLID_FILL,
        "sparse infill" | "internal infill" | "fill" => kind::SPARSE_FILL,
        "top surface" | "top solid infill" | "ironing" => kind::TOP_SURFACE,
        "bridge" | "internal bridge" | "bridge infill" | "internal bridge infill" => kind::BRIDGE,
        "skirt" | "brim" | "skirt/brim" => kind::SKIRT,
        "custom" | "prime tower" | "wipe tower" | "prime-tower" => kind::PURGE,
        s if s.starts_with("support") => kind::SUPPORT,
        _ => kind::UNKNOWN,
    }
}

/// One extruding move.
#[derive(Clone, Copy, Debug)]
pub struct Line {
    a: [f64; 3],
    b: [f64; 3],
    /// Plastic in all the lines before this one, and in this one, mm^3.
    before: f64,
    volume: f64,
    kind: u8,
}

/// Reads G-code as it comes, in pieces of any size.
struct Gcode {
    rest: Vec<u8>,
    /// Bytes read, up to `rest`, and up to the first line that lays plastic.
    read_to: u64,
    first_line: Option<u64>,
    at: [f64; 3],
    e: f64,
    relative: bool,
    relative_e: bool,
    kind: u8,
    laid: f64,
}

/// `X Y Z E I J` of a move.
type Given = [Option<f64>; 6];

impl Gcode {
    fn new() -> Self {
        Self {
            rest: Vec::new(),
            read_to: 0,
            first_line: None,
            // Not a number until the file says where it is, so a line from there matches nothing
            at: [f64::NAN; 3],
            e: 0.0,
            relative: false,
            relative_e: false,
            kind: kind::UNKNOWN,
            laid: 0.0,
        }
    }

    fn read(&mut self, bytes: &[u8], out: &mut Vec<Line>) {
        let mut rest = std::mem::take(&mut self.rest);
        rest.extend_from_slice(bytes);
        let mut from = 0;
        while let Some(n) = rest[from..].iter().position(|&b| b == b'\n') {
            self.line(&String::from_utf8_lossy(&rest[from..from + n]), out);
            from += n + 1;
            if self.first_line.is_none() && !out.is_empty() {
                self.first_line = Some(self.read_to + from as u64);
            }
        }
        self.read_to += from as u64;
        rest.drain(..from);
        self.rest = rest;
    }

    fn line(&mut self, text: &str, out: &mut Vec<Line>) {
        let (code, comment) = text.split_once(';').unwrap_or((text, ""));
        let comment = comment.trim();
        if let Some(name) = comment.strip_prefix("TYPE:").or(comment.strip_prefix("FEATURE:")) {
            self.kind = kind_of(name);
        }
        let mut words = code.split_ascii_whitespace();
        let Some(command) = words.next() else {
            return;
        };
        let mut given: Given = [None; 6];
        for w in words {
            let letter = w.as_bytes()[0].to_ascii_uppercase();
            if let Some(i) = b"XYZEIJ".iter().position(|&l| l == letter) {
                given[i] = w.get(1..).and_then(|v| v.parse().ok());
            }
        }
        match command.to_ascii_uppercase().as_str() {
            "G0" | "G1" => {
                let (to, e) = (self.target(&given), self.extruded(&given));
                self.go(to, e, out)
            }
            "G2" => self.arc(&given, -1.0, out),
            "G3" => self.arc(&given, 1.0, out),
            "G90" => self.relative = false,
            "G91" => self.relative = true,
            "M82" => self.relative_e = false,
            "M83" => self.relative_e = true,
            "G92" => {
                for (at, given) in self.at.iter_mut().zip(given) {
                    *at = given.unwrap_or(*at);
                }
                self.e = given[3].unwrap_or(self.e);
            }
            _ => {}
        }
    }

    fn target(&self, given: &Given) -> [f64; 3] {
        std::array::from_fn(|i| match given[i] {
            Some(v) if self.relative => self.at[i] + v,
            Some(v) => v,
            None => self.at[i],
        })
    }

    /// Filament this move feeds, in mm.
    fn extruded(&mut self, given: &Given) -> f64 {
        match given[3] {
            None => 0.0,
            // Klipper's G91 makes the extruder relative as well
            Some(e) if self.relative || self.relative_e => e,
            Some(e) => e - std::mem::replace(&mut self.e, e),
        }
    }

    fn go(&mut self, to: [f64; 3], e: f64, out: &mut Vec<Line>) {
        let a = std::mem::replace(&mut self.at, to);
        if e > 0.0 && (a[0] != to[0] || a[1] != to[1]) {
            let volume = e * FILAMENT_MM2;
            out.push(Line { a, b: to, before: self.laid, volume, kind: self.kind });
            self.laid += volume;
        }
    }

    fn arc(&mut self, given: &Given, turn: f64, out: &mut Vec<Line>) {
        let (from, to, e) = (self.at, self.target(given), self.extruded(given));
        let (i, j) = (given[4].unwrap_or(0.0), given[5].unwrap_or(0.0));
        let (radius, center) = (i.hypot(j), [from[0] + i, from[1] + j]);
        let start = (-j).atan2(-i);
        let end = (to[1] - center[1]).atan2(to[0] - center[0]);
        let mut sweep = (turn * (end - start)).rem_euclid(TAU);
        if sweep < 1e-6 {
            sweep = TAU;
        }
        // Klipper makes 1 mm pieces of it
        let n = (radius * sweep).ceil().clamp(1.0, 10_000.0) as u32;
        for k in 1..=n {
            let f = k as f64 / n as f64;
            let angle = start + turn * sweep * f;
            let p = [
                center[0] + radius * angle.cos(),
                center[1] + radius * angle.sin(),
                from[2] + (to[2] - from[2]) * f,
            ];
            self.go(if k == n { to } else { p }, e / n as f64, out);
        }
    }
}

/// The print Klipper is on, as Moonraker tells it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Job {
    pub file: String,
    pub size: u64,
    pub position: u64,
    /// Printing or paused.
    pub active: bool,
}

/// What `Follower` tells `LineTypes`.
pub enum News {
    NewFile,
    Lines(Vec<Line>),
    /// Klipper's state at this poll. `reached`: it has read the first line that lays plastic.
    Now { active: bool, reached: bool },
}

/// Reads the file along with Klipper. Doesn't know where the bytes come from.
pub struct Follower {
    file: String,
    position: u64,
    read_to: u64,
    gcode: Gcode,
}

impl Follower {
    pub fn new() -> Self {
        Self { file: String::new(), position: 0, read_to: 0, gcode: Gcode::new() }
    }

    /// Call at every poll.
    pub fn update(&mut self, job: &Job, tell: &mut impl FnMut(News)) {
        // Klipper goes back to zero when a print ends, which mustn't look like the next one
        if job.active {
            if job.file != self.file || job.position < self.position {
                *self = Self { file: job.file.clone(), ..Self::new() };
                tell(News::NewFile);
            }
            self.position = job.position;
        }
        let reached = self.gcode.first_line.is_some_and(|at| self.position >= at);
        tell(News::Now { active: job.active, reached });
    }

    /// The next piece of the file to read, if it's time.
    pub fn wanted(&self, job: &Job) -> Option<(u64, u64)> {
        let to = (self.position + AHEAD_BYTES).min(job.size).min(self.read_to + MOST_BYTES);
        (job.active && to > self.read_to).then_some((self.read_to, to))
    }

    pub fn read(&mut self, bytes: &[u8], tell: &mut impl FnMut(News)) {
        let mut lines = Vec::new();
        self.gcode.read(bytes, &mut lines);
        if !lines.is_empty() {
            tell(News::Lines(lines));
        }
        self.read_to += bytes.len() as u64;
    }
}

/// How beads got their type.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Counts {
    /// They lie on a line of this type.
    pub matched: u64,
    /// They lie on none, so they got the type at that place in the file.
    pub by_place: u64,
    /// Laid before the file's first line.
    pub purge: u64,
    /// Left as the machine said.
    pub left: u64,
    /// Times the search started again somewhere else in the file.
    pub jumps: u64,
}

/// Farthest that a bead can be from the line it lies on, mm: less than half a line's width.
const NEAR_MM: f64 = 0.18;
/// Sine of the largest angle between the two.
const PARALLEL: f64 = 0.45;
/// A bead or line shorter than this has no direction worth comparing.
const DIRECTION_MM: f64 = 0.4;
/// Lines are looked for this much plastic around the expected place, and more after a miss.
const WINDOW_MM3: f64 = 2.0;
const WINDOW_GROWS: f64 = 0.3;
/// The first bead can be this far into the file: an empty nozzle takes a while to give plastic.
const START_MM3: f64 = 50.0;
/// Lines kept behind the nozzle.
const BEHIND_MM3: f64 = 20.0;
/// How many millimeters off the line are as bad as 1 mm^3 away from the expected place in the
/// file, as 1 mm off the expected height, and as a right angle.
const PLACE_COST: f64 = 0.05;
const HEIGHT_COST: f64 = 0.5;
const ANGLE_COST: f64 = 0.2;
/// Every this much bead has one vote on its type.
const SAMPLE_MM: f64 = 1.0;
const MOST_SAMPLES: f64 = 24.0;
/// After this many beads that lie on no line, look through everything that's been read, but not on
/// other layers: that's farther than this, half a usual layer, from how high beads usually are
/// above their lines. "Usually" is an average that each match changes by this share.
const LOST: usize = 5;
const SAME_LAYER_MM: f64 = 0.1;
const NEW_LIFT: f64 = 0.1;

/// A place in the file that a bead was found at.
#[derive(Clone, Copy)]
struct Place {
    /// Plastic in the file up to here, and laid by the machine up to here.
    file: f64,
    laid: f64,
    /// How much higher the bead is than its line says: mesh and Z offset.
    lift: f64,
    kind: u8,
}

struct Missed {
    bead: Bead,
    laid: f64,
}

struct Found {
    kind: u8,
    /// Lies on a line, rather than only being laid at that point of the print.
    matched: bool,
    place: Option<Place>,
}

/// Gives beads their types, in the order they were laid.
#[derive(Default)]
pub struct LineTypes {
    lines: VecDeque<Line>,
    active: bool,
    /// Polls since Klipper read the first line, and since it stopped printing.
    since_reached: u32,
    since_active: u32,
    laid: f64,
    place: Option<Place>,
    /// How much higher matched beads usually are than their lines say.
    lift: Option<f64>,
    missed: VecDeque<Missed>,
    pub counts: Counts,
}

impl LineTypes {
    pub fn hear(&mut self, news: News) {
        match news {
            News::NewFile => *self = Self::default(),
            News::Lines(lines) => self.lines.extend(lines),
            News::Now { active, reached } => {
                self.active = active;
                self.since_active = if active { 0 } else { self.since_active.saturating_add(1) };
                self.since_reached = if reached { self.since_reached.saturating_add(1) } else { 0 };
            }
        }
    }

    /// Klipper has stopped reading, and everything it read has been printed.
    pub fn is_over(&self) -> bool {
        !self.active && self.since_active >= DRAINED_POLLS
    }

    /// The type of the next finished bead.
    pub fn label(&mut self, bead: &Bead) -> u8 {
        if bead.kind == kind::STRING || bead.kind == kind::PURGE {
            return bead.kind;
        }
        let found = self.find(bead);
        self.laid += bead.volume_mm3();
        match found {
            Some(f) if f.matched => {
                self.place = f.place;
                if let Some(p) = f.place {
                    let usual = self.lift.get_or_insert(p.lift);
                    *usual += (p.lift - *usual) * NEW_LIFT;
                }
                self.missed.clear();
                self.forget();
                self.counts.matched += 1;
                f.kind
            }
            Some(f) if self.place.is_some() => {
                self.place = f.place.or(self.place);
                self.counts.by_place += 1;
                self.miss(bead).unwrap_or(f.kind)
            }
            Some(f) => {
                self.counts.purge += 1;
                f.kind
            }
            None => {
                self.counts.left += 1;
                bead.kind
            }
        }
    }

    /// The type of the bead being laid now.
    pub fn peek(&self, bead: &Bead) -> u8 {
        if bead.kind == kind::STRING || bead.kind == kind::PURGE {
            return bead.kind;
        }
        self.find(bead).map_or(bead.kind, |f| f.kind)
    }

    fn find(&self, bead: &Bead) -> Option<Found> {
        let Some(mut place) = self.place else {
            return self.find_first(bead);
        };
        let volume = bead.volume_mm3();
        let n = (bead.length_mm() / SAMPLE_MM).ceil().clamp(1.0, MOST_SAMPLES) as u32;
        let mut votes = [0u32; 16];
        let mut last = None;
        for k in 0..n {
            let f = (k as f64 + 0.5) / n as f64;
            let laid = self.laid + volume * f;
            let window = WINDOW_MM3 + WINDOW_GROWS * (laid - place.laid);
            if let Some(at) = self.nearest(bead, f, laid, place, window) {
                votes[at.kind as usize] += 1;
                place = at;
                last = Some(at);
            }
        }
        let hits: u32 = votes.iter().sum();
        if hits > 0 && hits * 2 >= n {
            let kind = (0..votes.len()).rev().max_by_key(|&k| votes[k]).unwrap_or_default();
            return Some(Found { kind: kind as u8, matched: true, place: last });
        }
        if self.is_over() {
            return None;
        }
        // Nothing there. After a line, that's the last of its plastic, laid while moving away
        if self.missed.is_empty() {
            return Some(Found { kind: place.kind, matched: false, place: last });
        }
        // Again and again: a shifted layer, or a macro
        let expected = place.file + self.laid + 0.5 * volume - place.laid;
        let at = self.lines.partition_point(|l| l.before + l.volume < expected);
        let line = self.lines.get(at).or(self.lines.back())?;
        Some(Found { kind: line.kind, matched: false, place: last })
    }

    /// Nothing from the file has been seen yet.
    fn find_first(&self, bead: &Bead) -> Option<Found> {
        if bead.length_mm() > DIRECTION_MM {
            let start = Place { file: 0.0, laid: self.laid, lift: f64::NAN, kind: kind::UNKNOWN };
            if let Some(at) = self.nearest(bead, 0.5, self.laid, start, START_MM3) {
                return Some(Found { kind: at.kind, matched: true, place: Some(at) });
            }
        }
        let before_first = self.active && self.since_reached < DRAINED_POLLS;
        before_first.then_some(Found { kind: kind::PURGE, matched: false, place: None })
    }

    /// The line that this point of a bead most likely lies on, out of those within `window` mm^3.
    fn nearest(&self, bead: &Bead, f: f64, laid: f64, from: Place, window: f64) -> Option<Place> {
        let expected = from.file + laid - from.laid;
        // From the last match on, as everything since may have been plastic that isn't in the file
        let (low, high) = (from.file - window, expected + window);
        let first = self.lines.partition_point(|l| l.before + l.volume < low);
        let mut best: Option<(f64, Place)> = None;
        for line in self.lines.range(first..).take_while(|l| l.before <= high) {
            let Some((off, file, lift)) = lies_on(bead, f, line) else {
                continue;
            };
            let height = if from.lift.is_nan() { 0.0 } else { (lift - from.lift).abs() };
            let cost = off + PLACE_COST * (file - expected).abs() + HEIGHT_COST * height;
            if best.as_ref().is_none_or(|b| cost < b.0) {
                best = Some((cost, Place { file, laid, lift, kind: line.kind }));
            }
        }
        best.map(|(_, place)| place)
    }

    /// Remembers a bead that lies on no line. After several, looks for a place in the file where
    /// they all do: some of it may have been skipped, such as an object the user excluded.
    fn miss(&mut self, bead: &Bead) -> Option<u8> {
        if bead.length_mm() < DIRECTION_MM {
            return None;
        }
        let laid = self.laid - 0.5 * bead.volume_mm3();
        self.missed.push_back(Missed { bead: *bead, laid });
        if self.missed.len() < LOST {
            return None;
        }
        let usual = self.lift?;
        let there = self.lines.iter().find_map(|line| {
            let (_, file, lift) = lies_on(bead, 0.5, line)?;
            if (lift - usual).abs() > SAME_LAYER_MM {
                return None;
            }
            let here = Place { file, laid, lift, kind: line.kind };
            let earlier = self.missed.iter().rev().skip(1);
            earlier.into_iter().try_fold(here, |next, m| self.just_before(m, next))?;
            Some(here)
        });
        let Some(here) = there else {
            self.missed.pop_front();
            return None;
        };
        self.missed.clear();
        self.place = Some(here);
        self.counts.jumps += 1;
        Some(here.kind)
    }

    fn just_before(&self, m: &Missed, next: Place) -> Option<Place> {
        let between = next.laid - m.laid;
        let (expected, window) = (next.file - between, 0.5 * WINDOW_MM3 + WINDOW_GROWS * between);
        let first = self.lines.partition_point(|l| l.before + l.volume < expected - window);
        let mut near = self.lines.range(first..).take_while(|l| l.before <= expected + window);
        near.find_map(|line| {
            let (_, file, lift) = lies_on(&m.bead, 0.5, line)?;
            Some(Place { file, laid: m.laid, lift, kind: line.kind })
        })
    }

    fn forget(&mut self) {
        let Some(place) = self.place else {
            return;
        };
        while self.lines.front().is_some_and(|l| l.before + l.volume < place.file - BEHIND_MM3) {
            self.lines.pop_front();
        }
    }
}

/// Whether the point a fraction `f` along a bead lies on a line that runs the same way. If so: how
/// far off it is, with something added for the angle; how much plastic the file has up to there;
/// and how much higher the bead is.
fn lies_on(bead: &Bead, f: f64, line: &Line) -> Option<(f64, f64, f64)> {
    let [x, y, z]: [f64; 3] = std::array::from_fn(|i| {
        bead.start[i] as f64 + (bead.end[i] - bead.start[i]) as f64 * f
    });
    let d = [line.b[0] - line.a[0], line.b[1] - line.a[1]];
    let line_mm = d[0].hypot(d[1]);
    let [px, py] = [x - line.a[0], y - line.a[1]];
    let along = ((px * d[0] + py * d[1]) / (line_mm * line_mm)).clamp(0.0, 1.0);
    let off = (px - d[0] * along).hypot(py - d[1] * along);
    if off > NEAR_MM || off.is_nan() {
        return None;
    }
    let mut cost = off;
    let b = [(bead.end[0] - bead.start[0]) as f64, (bead.end[1] - bead.start[1]) as f64];
    let bead_mm = b[0].hypot(b[1]);
    if bead_mm > DIRECTION_MM && line_mm > DIRECTION_MM {
        let sine = (b[0] * d[1] - b[1] * d[0]).abs() / (bead_mm * line_mm);
        if sine > PARALLEL {
            return None;
        }
        cost += ANGLE_COST * sine;
    }
    let lift = z - (line.a[2] + (line.b[2] - line.a[2]) * along);
    Some((cost, line.before + line.volume * along, lift))
}

#[cfg(test)]
#[path = "../../sim-machine/tests/common/mod.rs"]
mod rig;

#[cfg(test)]
#[path = "line_types_test.rs"]
mod tests;
