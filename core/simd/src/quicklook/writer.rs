//! The second half of quick look, on its own thread: finds out what each bead is part of and where
//! the layers start, and writes everything down while the machine runs on.

use super::output::Output;
use super::timeline::Row;
use crate::line_types::{Counts, Follower, Job, LineTypes};
use serde_json::{json, Map, Value};
use sim_machine::{kind, Bead, BEAD_BYTES};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

/// How often the page and the terminal hear how far it is.
const SHOW: Duration = Duration::from_secs(1);
/// Polls after the end, for the beads that finish then: see `LineTypes::is_over`.
const POLLS_AFTER: u32 = 25;
/// A bead this much higher or lower than the one before is on another layer, mm.
const NEW_LAYER_MM: f32 = 0.04;

/// What happened in a quarter of a second of the print.
#[derive(Default)]
pub struct Slice {
    pub t: f64,
    /// Byte of the file that the toolhead has reached.
    pub file: u64,
    /// The beads finished in it, each with the same one as the G-code asked for it: a line in the
    /// air sags, and then only that one is at the file's height.
    pub beads: Vec<(Bead, Bead)>,
    pub rows: Vec<Row>,
    /// Layers that started: when, where in the file, and beads finished by then.
    pub layers: Vec<(f64, u64, usize)>,
    pub skipped: Vec<Value>,
    pub problems: Vec<Value>,
    /// The problem that ends the print.
    pub stopped: Option<Value>,
    /// Nothing comes after this one.
    pub ended: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Layer {
    bead: usize,
    t: f64,
    file: u64,
    /// Height of its longest bead. The first may be a smear on the way up.
    z: f32,
    longest: f64,
}

/// Where the layers start: at the slicer's comments, or where beads change height if it has none.
#[derive(Default)]
struct Layers {
    named: Vec<Layer>,
    /// Started, but its first bead isn't finished.
    waiting: Option<Layer>,
    by_height: Vec<Layer>,
    /// Height of the latest bead that isn't a string.
    z: f32,
}

impl Layers {
    fn start(&mut self, (t, file, bead): (f64, u64, usize)) {
        self.waiting = Some(Layer { bead, t, file, z: 0.0, longest: 0.0 });
    }

    fn bead(&mut self, i: usize, bead: &Bead, t: f64, file: u64) {
        if bead.kind == kind::STRING {
            return;
        }
        let z = bead.end[2];
        // The bead being laid when the layer changed belongs to the one before
        let is_last_of_old = |w: &Layer| i < w.bead || (i == w.bead && z == self.z);
        let longest = bead.length_mm();
        if let Some(w) = self.waiting.take_if(|w| !is_last_of_old(w)) {
            self.named.push(Layer { bead: i, z, longest, ..w });
        } else if let Some(l) = self.named.last_mut().filter(|l| l.longest < longest) {
            (l.z, l.longest) = (z, longest);
        }
        self.z = z;
        let same = |l: &Layer| (l.z - z).abs() <= NEW_LAYER_MM;
        let lies_flat = (z - bead.start[2]).abs() < 0.01 && longest > 1.0;
        if bead.kind != kind::PURGE && lies_flat && !self.by_height.last().is_some_and(same) {
            self.by_height.push(Layer { bead: i, t, file, z, longest });
        }
    }

    fn list(&self) -> Value {
        let layers = if self.named.is_empty() { &self.by_height } else { &self.named };
        let hundredths = |z: f32| (z as f64 * 100.0).round() / 100.0;
        layers
            .iter()
            .map(|l| json!({"bead": l.bead, "t": l.t, "file": l.file, "z": hundredths(l.z)}))
            .collect()
    }
}

pub struct Writer {
    pub out: Output,
    /// Everything in the header that was known at the start.
    pub head: Map<String, Value>,
    pub gcode: File,
    pub gcode_bytes: u64,
    pub started: Instant,
}

/// How it went, for the terminal.
pub struct Done {
    pub beads: usize,
    pub rows: usize,
    pub t: f64,
    /// Why the print can't be finished.
    pub stopped: Option<String>,
    /// How the beads got their types.
    pub types: Counts,
}

#[derive(Default)]
struct Lists {
    layers: Layers,
    skipped: Vec<Value>,
    problems: Vec<Value>,
    stopped: Option<Value>,
    ended: bool,
    done: usize,
    rows: usize,
    t: f64,
    file: u64,
}

impl Writer {
    /// Nothing comes out if the slices stop before their end: half a print would look like a whole one.
    pub fn run(mut self, slices: Receiver<Slice>) -> Result<Option<Done>, String> {
        let mut lists = Lists::default();
        let (mut types, mut follower) = (LineTypes::default(), Follower::new());
        let mut job = Job { file: "print".into(), size: self.gcode_bytes, position: 0, active: true };
        let mut shown = Instant::now();
        for slice in slices {
            job.position = slice.file.min(self.gcode_bytes);
            self.read_lines(&job, &mut follower, &mut types)?;
            let mut beads = slice.beads.as_slice();
            for layer in slice.layers {
                let old = beads.split_off(..layer.2 - lists.done).ok_or("a bead is missing")?;
                self.beads(old, &mut types, &mut lists)?;
                lists.layers.start(layer);
            }
            self.beads(beads, &mut types, &mut lists)?;
            for row in &slice.rows {
                self.out.row(row)?;
            }
            lists.rows += slice.rows.len();
            lists.skipped.extend(slice.skipped);
            lists.problems.extend(slice.problems);
            lists.stopped = slice.stopped.or(lists.stopped);
            lists.ended = slice.ended;
            (lists.t, lists.file) = (slice.t, job.position);
            if shown.elapsed() >= SHOW {
                shown = Instant::now();
                self.show(&lists)?;
            }
        }
        if !lists.ended {
            self.out.discard();
            return Ok(None);
        }
        job.active = false;
        for _ in 0..POLLS_AFTER {
            self.read_lines(&job, &mut follower, &mut types)?;
        }
        let header = self.header(&lists, true);
        self.out.finish(header)?;
        let Lists { done, rows, t, stopped, .. } = lists;
        let stopped = stopped.and_then(|s| Some(s["text"].as_str()?.to_string()));
        Ok(Some(Done { beads: done, rows, t, stopped, types: types.counts }))
    }

    /// Reads the file as far ahead of the toolhead as the live simulator does.
    fn read_lines(
        &mut self,
        job: &Job,
        follower: &mut Follower,
        types: &mut LineTypes,
    ) -> Result<(), String> {
        follower.update(job, &mut |news| types.hear(news));
        while let Some((from, to)) = follower.wanted(job) {
            let mut bytes = vec![0; (to - from) as usize];
            let read = self.gcode.seek(SeekFrom::Start(from));
            read.and_then(|_| self.gcode.read_exact(&mut bytes)).map_err(|e| e.to_string())?;
            follower.read(&bytes, &mut |news| types.hear(news));
        }
        Ok(())
    }

    fn beads(
        &mut self,
        beads: &[(Bead, Bead)],
        types: &mut LineTypes,
        l: &mut Lists,
    ) -> Result<(), String> {
        let mut bytes = Vec::with_capacity(beads.len() * BEAD_BYTES);
        for (bead, asked) in beads {
            let kind = types.label(asked);
            l.layers.bead(l.done, &Bead { kind, ..*asked }, l.t, l.file);
            bytes.extend(Bead { kind, ..*bead }.to_bytes());
            l.done += 1;
        }
        self.out.beads(&bytes)
    }

    fn header(&self, l: &Lists, done: bool) -> Map<String, Value> {
        let mut h = self.head.clone();
        let seconds = (self.started.elapsed().as_secs_f64() * 10.0).round() / 10.0;
        let whole = done && l.stopped.is_none();
        let share = if whole { 1.0 } else { l.file as f64 / self.gcode_bytes.max(1) as f64 };
        h.insert("done".into(), json!(done));
        h.insert("stopped".into(), json!(l.stopped));
        h.insert("progress".into(), json!({"share": share, "seconds": seconds}));
        h.insert("t".into(), json!(l.t));
        h.insert("beads".into(), json!({"plate": 0, "count": l.done}));
        h.insert("layers".into(), l.layers.list());
        h.insert("skipped".into(), json!(l.skipped));
        h.insert("problems".into(), json!(l.problems));
        h
    }

    fn show(&mut self, l: &Lists) -> Result<(), String> {
        let header = self.header(l, false);
        let share = header["progress"]["share"].as_f64().unwrap_or(0.0);
        eprintln!(
            "quicklook: {:.0}% in {:.0} s: {:.2} h of the print, {} beads, {} layers",
            share * 100.0,
            self.started.elapsed().as_secs_f64(),
            l.t / 3600.0,
            l.done,
            header["layers"].as_array().map_or(0, Vec::len),
        );
        self.out.show(header)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bead(z: f32, kind: u8) -> Bead {
        let (start, end) = ([0.0, 0.0, z], [2.0, 0.0, z]);
        Bead { start, end, width_um: 400, height_um: 200, kind, ..Bead::default() }
    }

    fn starts(l: &Layers) -> Vec<(u64, f64)> {
        let of = |v: &Value| (v["bead"].as_u64().unwrap(), v["z"].as_f64().unwrap());
        l.list().as_array().unwrap().iter().map(of).collect()
    }

    #[test]
    fn a_layer_starts_at_the_first_bead_after_the_comment() {
        let mut l = Layers::default();
        let heights = [0.25, 0.2, 0.2, 0.2, 0.4, 0.4];
        for (i, z) in heights.into_iter().enumerate() {
            if i == 1 {
                l.start((1.0, 100, 1));
            }
            if i == 3 {
                // Bead 3 was being laid as the layer changed
                l.start((3.0, 300, 3));
            }
            // The way up smears a little plastic
            let up = |b: Bead| Bead { end: [0.1, 0.0, 0.23], ..b };
            let b = bead(z, kind::INNER_WALL);
            l.bead(i, &if i == 4 { up(b) } else { b }, i as f64, 0);
        }
        assert_eq!(starts(&l), [(1, 0.2), (4, 0.4)]);
        assert_eq!(l.list()[1]["file"], 300);
    }

    #[test]
    fn without_comments_layers_come_from_the_height() {
        let mut l = Layers::default();
        let beads = [
            bead(0.25, kind::PURGE),
            bead(0.2, kind::UNKNOWN),
            bead(0.21, kind::UNKNOWN),
            bead(0.6, kind::STRING),
            bead(0.4, kind::UNKNOWN),
        ];
        for (i, b) in beads.iter().enumerate() {
            l.bead(i, b, 0.0, 0);
        }
        assert_eq!(starts(&l), [(1, 0.2), (4, 0.4)]);
    }
}
