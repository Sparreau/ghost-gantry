//! Quick look: a whole print in minutes. Klipper's batch mode works out every step of a G-code file
//! without a board, and this drives the machine model with them as fast as it can: no firmware, no
//! clock and no waiting. `firmware/quicklook/quicklook.py` starts both.
//!
//! What batch mode can't do, homing, leveling and heating, counts as having gone perfectly. The
//! result says so in words the page can show.

mod batch;
mod notes;
mod output;
mod timeline;
mod writer;

use crate::build_file::BuildFile;
use crate::state;
use batch::{Board, Dictionary, Tail};
use notes::{Note, What};
use output::Output;
use serde_json::{json, Map, Value};
use sim_machine::{material, Drives, FanCools, Machine, MachineConfig, TRACK_NS};
use sim_types::{Id, Ns, World};
use std::collections::VecDeque;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::time::{Duration, Instant};
use timeline::{Row, Timeline};
use writer::{Slice, Writer};

const USAGE: &str = "\
Usage: simd quicklook [options] <build.toml> <result.dwql>
  --batch DIR        where Klipper's batch mode is writing out.serial, notes.jsonl and the rest
  --dict FILE        the main board's dictionary
  --dict NAME=FILE   another board's, by Klipper's name for it
  --about FILE       JSON to put in the result: what it was made from";

const SECOND: f64 = 1e9;
/// The machine's own tick. Between two, the order of different motors' steps makes no difference.
const TICK: Ns = 100_000;
/// The path is looked at this often, and when nothing has moved for a while, less often.
const LOOK: Ns = TRACK_NS;
const LOOK_AT_REST: Ns = 50_000_000;
const REST: Ns = 500_000_000;
/// As often as the live simulator asks Klipper how far it is.
const SLICE: Ns = 250_000_000;
/// The machine runs on for this long after the last command, to finish its last bead.
const AFTER_S: f64 = 1.0;
/// Klipper writes something at least this often.
const PATIENCE: Duration = Duration::from_secs(120);

/// Said in every result. The rest depends on the printer.
const NOTES: [&str; 5] = [
    "Homing, leveling and measuring the bed aren't tested here. Klipper's batch mode pretends that \
     every endstop and probe triggered.",
    "The bed is flat and the gantry level, as after a perfect leveling. A live print follows the \
     real plate's shape.",
    "Every temperature is reached the moment it's asked for, and holds exactly.",
    "No board runs, so this finds no timing or communication errors.",
    "The nozzle's path leaves out the ringing of the belts. The plastic has it.",
];
const CHANGER_NOTE: &str = "The filament changer's lanes are left out. The color changes on the \
                            spot, without a cut, a purge or a mix of colors.";

struct Args {
    build: PathBuf,
    to: PathBuf,
    batch: PathBuf,
    about: Option<PathBuf>,
    /// Klipper's name for each board, `mcu` first, and its dictionary.
    dicts: Vec<(String, PathBuf)>,
}

fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Args, String> {
    let (mut batch, mut about, mut dicts, mut paths) = (None, None, Vec::new(), Vec::new());
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or(format!("{arg} needs a value"));
        match arg.as_str() {
            "--batch" => batch = Some(value()?.into()),
            "--about" => about = Some(value()?.into()),
            "--dict" => {
                let v = value()?;
                let (name, file) = v.split_once('=').unwrap_or(("mcu", &v));
                dicts.push((name.to_string(), file.into()));
            }
            _ if arg.starts_with('-') => return Err(format!("unknown: {arg}")),
            _ => paths.push(PathBuf::from(arg)),
        }
    }
    let [build, to] = <[PathBuf; 2]>::try_from(paths).map_err(|_| "which build file and result?")?;
    let batch = batch.ok_or("where is batch mode writing? --batch")?;
    if !dicts.iter().any(|d| d.0 == "mcu") {
        return Err("which dictionary has the main board? --dict".into());
    }
    Ok(Args { build, to, batch, about, dicts })
}

pub fn main(args: impl Iterator<Item = String>) -> Result<(), String> {
    let args = parse_args(args).map_err(|e| format!("{e}\n{USAGE}"))?;
    let done = look(&args)?;
    eprintln!(
        "quicklook: done: {:.2} h of the print, {} beads, {} rows, {} problems",
        done.0.t / 3600.0,
        done.0.beads,
        done.0.rows,
        done.1
    );
    let c = &done.0.types;
    eprintln!(
        "quicklook: line types: {} beads lie on a line of the file, {} got the type at their place \
         in it, {} are purge, {} unknown",
        c.matched, c.by_place, c.purge, c.left
    );
    if let Some(why) = done.0.stopped {
        eprintln!("quicklook: {why}");
    }
    Ok(())
}

fn at(path: &Path, e: impl std::fmt::Display) -> String {
    format!("{}: {e}", path.display())
}

fn look(args: &Args) -> Result<(writer::Done, usize), String> {
    let started = Instant::now();
    let mut batch = Batch { folder: args.batch.clone(), quiet_since: Instant::now(), refused: false };
    let gcode_path = batch.wait_for("job.gcode")?;
    let mut gcode = File::open(&gcode_path).map_err(|e| at(&gcode_path, e))?;
    let gcode_bytes = gcode.metadata().map_err(|e| at(&gcode_path, e))?.len();
    let spools = Spools::read(&mut gcode, gcode_bytes).map_err(|e| at(&gcode_path, e))?;

    let text = std::fs::read_to_string(&args.build).map_err(|e| at(&args.build, e))?;
    let build = BuildFile::parse(&text).map_err(|e| at(&args.build, e))?;
    let real = MachineConfig::from_build_file(&text).map_err(|e| at(&args.build, e))?;
    let motors = real.motors.iter().map(|m| m.name.clone()).collect();
    let mut cfg = real.ideal();
    spools.load(&mut cfg);
    let machine = Machine::new(cfg).map_err(|e| at(&args.build, e))?;

    let folder = args.build.parent().and_then(Path::file_name).unwrap_or_default();
    let mut head = state::introduce(
        &build.printer.name,
        &folder.to_string_lossy(),
        build.printer.structure.as_deref(),
        &machine,
    );
    head.insert("quick".into(), json!(true));
    head.insert("within_mm".into(), json!(timeline::WITHIN_MM));
    head.insert("radians_per_mm".into(), radians_per_mm(&machine));
    head.insert("tools".into(), spools.list(machine.config()));
    head.insert("mixes".into(), json!({}));
    if let Some(about) = &args.about {
        let text = std::fs::read_to_string(about).map_err(|e| at(about, e))?;
        head.insert("made".into(), serde_json::from_str(&text).map_err(|e| at(about, e))?);
    }

    let mut look = Look::new(args, batch, machine, build, motors);
    look.meet_the_boards()?;
    let changer = look.changer.then_some(CHANGER_NOTE);
    head.insert("notes".into(), NOTES.into_iter().chain(changer).collect());
    let out = Output::create(&args.to)?;
    let writer = Writer { out, head, gcode, gcode_bytes, started };
    let (send, slices) = sync_channel(256);
    std::thread::scope(|s| {
        let writer = s.spawn(|| writer.run(slices));
        let went = look.run(&send);
        drop(send);
        let done = writer.join().map_err(|_| "the writer stopped")?;
        // If the writer failed, the other error is only that it's gone
        match (went, done) {
            (_, Err(e)) | (Err(e), _) => Err(e),
            (Ok(()), Ok(done)) => done.ok_or("the print has no end".into()),
        }
    })
    .map(|done| (done, look.problems))
}

/// How far each motor turns for a millimeter of X, Y, Z and filament. A motor's angle is that,
/// added up, plus some constant.
fn radians_per_mm(m: &Machine) -> Value {
    let motors = &m.config().motors;
    motors
        .iter()
        .map(|m| {
            let r = std::f64::consts::TAU * m.gear_ratio / m.rotation_distance;
            match m.drives {
                Drives::A => json!([r, r, 0.0, 0.0]),
                Drives::B => json!([r, -r, 0.0, 0.0]),
                Drives::Extruder => json!([0.0, 0.0, 0.0, r]),
                _ => json!([0.0, 0.0, r, 0.0]),
            }
        })
        .collect()
}

/// What Klipper's batch mode is writing.
struct Batch {
    folder: PathBuf,
    quiet_since: Instant,
    /// Klipper refused a command. It ends with an error then, but what it wrote is good.
    refused: bool,
}

impl Batch {
    fn file(&self, name: &str) -> PathBuf {
        self.folder.join(name)
    }

    fn wait_for(&mut self, name: &str) -> Result<PathBuf, String> {
        let path = self.file(name);
        let mut copied = 0;
        while !path.exists() {
            // Before Klipper starts, `run.sh` copies the print file. A long one takes minutes on a
            // busy disk
            let size = std::fs::metadata(self.file("copy.gcode")).map_or(0, |m| m.len());
            if size != copied {
                (copied, self.quiet_since) = (size, Instant::now());
            }
            if self.quiet_since.elapsed() > PATIENCE {
                return Err(format!("{} never came", path.display()));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(path)
    }

    /// Whether Klipper has ended. Then everything it wrote is there.
    fn is_done(&self) -> Result<bool, String> {
        let Ok(code) = std::fs::read_to_string(self.file("batch.done")) else {
            return Ok(false);
        };
        if code.trim() == "0" || self.refused {
            return Ok(true);
        }
        if code.trim() == "137" {
            return Err("Klipper was killed, most likely for using too much memory".into());
        }
        let log = std::fs::read(self.file("batch.log")).unwrap_or_default();
        let log = String::from_utf8_lossy(&log);
        let why = log.lines().rev().find(|l| l.starts_with(['E', 'W']) && l.contains("root:"));
        Err(format!(
            "Klipper stopped with code {}: {}",
            code.trim(),
            why.or(log.lines().last()).unwrap_or("it left no log")
        ))
    }

    /// Nothing new: wait a little, unless Klipper has ended. Then says so.
    fn wait(&self) -> Result<bool, String> {
        if self.is_done()? {
            return Ok(true);
        }
        if self.quiet_since.elapsed() > PATIENCE {
            return Err(format!("Klipper has written nothing for {} s", PATIENCE.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(5));
        Ok(false)
    }
}

/// A stepper motor: where its steps come from, and what they turn.
struct Axis {
    board: usize,
    oid: usize,
    motor: Id,
    microsteps: u16,
    feeds: bool,
    ns: f64,
    next: Option<(Ns, bool)>,
}

struct Look<'a> {
    args: &'a Args,
    batch: Batch,
    machine: Machine,
    build: BuildFile,
    /// The build file's names, which its devices count.
    motors: Vec<String>,
    names: sim_machine::Names,
    tail: Tail,
    /// The start of a line that's still being written, and notes nobody has acted on yet.
    unread: Vec<u8>,
    notes: VecDeque<Note>,
    boards: Vec<Board>,
    axes: Vec<Axis>,
    changer: bool,

    now: Ns,
    last_step: Ns,
    /// No step comes before this.
    earliest: Ns,
    look_at: Ns,
    slice_at: Ns,
    /// What Klipper noted for later.
    due: VecDeque<(Ns, What)>,
    /// In a homing or probing move, whose steps don't count.
    dropping: bool,
    /// Where Klipper says the nozzle is, from the next step on.
    seat: Option<[f64; 3]>,
    untested: bool,
    file: u64,
    line: Option<Timeline>,
    slice: Slice,
    /// Beads that the writer has.
    handed: usize,
    problems: usize,
}

fn ns(seconds: f64) -> Ns {
    (seconds * SECOND).round().max(0.0) as Ns
}

impl<'a> Look<'a> {
    fn new(
        args: &'a Args,
        batch: Batch,
        machine: Machine,
        build: BuildFile,
        motors: Vec<String>,
    ) -> Look<'a> {
        Look {
            args,
            tail: Tail::new(batch.file("notes.jsonl")),
            batch,
            names: machine.names(),
            machine,
            build,
            motors,
            unread: Vec::new(),
            notes: VecDeque::new(),
            boards: Vec::new(),
            axes: Vec::new(),
            changer: false,
            now: 0,
            last_step: 0,
            earliest: 0,
            look_at: 0,
            slice_at: SLICE,
            due: VecDeque::new(),
            dropping: false,
            seat: None,
            untested: false,
            file: 0,
            line: None,
            slice: Slice::default(),
            handed: 0,
            problems: 0,
        }
    }

    /// Klipper's next note.
    fn note(&mut self) -> Result<Note, String> {
        loop {
            if let Some(note) = self.notes.pop_front() {
                return Ok(note);
            }
            if self.tail.more(&mut self.unread)? {
                self.batch.quiet_since = Instant::now();
            } else if self.batch.wait()? && !self.tail.more(&mut self.unread)? {
                return Err("Klipper ended without finishing the file".into());
            }
            if let Some(end) = self.unread.iter().rposition(|b| *b == b'\n') {
                let lines: Vec<u8> = self.unread.drain(..=end).collect();
                for line in String::from_utf8_lossy(&lines).lines() {
                    let note = notes::parse(line)?;
                    self.batch.refused |= matches!(note, Note::At(_, What::Refused { .. }));
                    self.notes.push_back(note);
                }
            }
        }
    }

    /// Reads the notes up to where the print starts: which motor is behind each stepper.
    fn meet_the_boards(&mut self) -> Result<(), String> {
        let mut known: Vec<(String, Option<String>, Option<String>)> = Vec::new();
        loop {
            match self.note()? {
                Note::Board { name, serial, uuid } => {
                    let dict = self.args.dicts.iter().find(|d| d.0 == name);
                    let dict = &dict.ok_or(format!("board {name} has no --dict"))?.1;
                    let text = std::fs::read_to_string(dict).map_err(|e| at(dict, e))?;
                    let dictionary = Dictionary::parse(&text).map_err(|e| at(dict, e))?;
                    let file = match name.as_str() {
                        "mcu" => "out.serial".to_string(),
                        name => format!("out.serial-{name}"),
                    };
                    self.boards.push(Board::new(dictionary, self.batch.file(&file)));
                    known.push((name, serial, uuid));
                }
                Note::Stepper { board, oid, step_pin, microsteps, amps } => {
                    let i = known.iter().position(|b| b.0 == board);
                    let i = i.ok_or(format!("a stepper on board {board}, which has no note"))?;
                    let (_, serial, uuid) = &known[i];
                    let motor = self
                        .build
                        .motor_at(serial.as_deref(), uuid.as_deref(), &step_pin)
                        .and_then(|m| self.motors.get(m as usize))
                        .and_then(|name| self.machine.motor_id(name))
                        .ok_or(format!("the build file has no motor at {board}:{step_pin}"))?;
                    let cfg = self.machine.config();
                    let feeds = cfg.motors[motor as usize].drives == Drives::Extruder;
                    let amps = amps.unwrap_or(cfg.torque.rated_amps as f32);
                    self.machine.motor_power(0, motor, true, amps);
                    self.boards[i].watch(oid);
                    let ns = SECOND / self.boards[i].dictionary.hz;
                    self.axes.push(Axis { board: i, oid, motor, microsteps, feeds, ns, next: None });
                }
                Note::Changer => self.changer = true,
                Note::Ready => return Ok(()),
                other => return Err(format!("too early for {other:?}")),
            }
        }
    }

    fn run(&mut self, send: &SyncSender<Slice>) -> Result<(), String> {
        loop {
            match self.note()? {
                Note::Until(t) => self.run_to(ns(t), send)?,
                Note::At(t, what) => {
                    let t = ns(t);
                    let after = self.due.iter().rposition(|d| d.0 <= t).map_or(0, |i| i + 1);
                    self.due.insert(after, (t, what));
                }
                Note::Skip { from, to, what, text } => self
                    .slice
                    .skipped
                    .push(json!({"from": from, "to": to, "what": what, "text": text})),
                Note::End(t) => {
                    self.run_to(ns(t + AFTER_S), send)?;
                    self.end(send);
                    return Ok(());
                }
                other => return Err(format!("too late for {other:?}")),
            }
        }
    }

    fn end(&mut self, send: &SyncSender<Slice>) {
        self.slice_at = self.now;
        self.slice.ended = true;
        if let Some(line) = self.line.take() {
            self.slice.rows.push(line.last());
        }
        self.hand_over(send);
        let lifted: u64 = self.boards.iter().map(|b| b.lifted).sum();
        eprintln!("quicklook: {lifted} steps came after a rest longer than their board's clock");
    }

    /// Reads the boards' output up to here.
    fn fill(&mut self, to: Ns) -> Result<(), String> {
        for board in &mut self.boards {
            while ns(board.until()) < to {
                if board.read()? {
                    self.batch.quiet_since = Instant::now();
                } else if self.batch.wait()? && !board.read()? {
                    board.finish()?;
                }
            }
        }
        for a in &mut self.axes {
            if a.next.is_none() {
                a.next = next(&mut self.boards, a);
            }
        }
        self.earliest = 0;
        Ok(())
    }

    fn run_to(&mut self, to: Ns, send: &SyncSender<Slice>) -> Result<(), String> {
        self.fill(to)?;
        while self.due.front().is_some_and(|d| d.0 <= to) {
            let (t, what) = self.due.pop_front().expect("there's one");
            self.play(t, send);
            self.apply(what);
        }
        self.play(to, send);
        Ok(())
    }

    fn apply(&mut self, what: What) {
        let t = self.now;
        match what {
            What::Place(at) => self.seat = Some(at),
            What::Drop => self.dropping = true,
            What::Keep => {
                self.dropping = false;
                self.take_seat(t);
            }
            What::Untested(on) => {
                self.gather_events();
                self.untested = on;
            }
            What::File(at) => self.file = at,
            What::Layer(at) => {
                let beads = self.machine.bead_count();
                self.slice.layers.push((t as f64 / SECOND, at, beads));
            }
            What::Heat { heater, c } => {
                let cfg = self.machine.config();
                let found = cfg.heaters.iter().find(|h| h.name == heater).map(|h| h.heats);
                let c = if c > 0.0 { c } else { cfg.heat.room_c };
                if let Some(heats) = found {
                    self.machine.hold_temperature(t, heats, c);
                }
            }
            What::PartFan(duty) => {
                let fans = self.machine.config().fans.iter();
                let part = fans.enumerate().filter(|(_, f)| f.cools == FanCools::Part);
                for i in part.map(|(i, _)| i).collect::<Vec<_>>() {
                    self.machine.fan(t, i as Id, duty);
                }
            }
            What::Tool(tool) => self.machine.use_tool(t, tool),
            What::Refused { at, text } => {
                let text = format!("The print stops here, as Klipper refuses a command: {text}");
                self.problem(t, text, at);
                self.slice.stopped = self.slice.problems.last().cloned();
            }
        }
    }

    fn problem(&mut self, t: Ns, text: String, file: u64) {
        self.problems += 1;
        self.slice.problems.push(json!({"t": t as f64 / SECOND, "file": file, "text": text}));
    }

    fn take_seat(&mut self, t: Ns) {
        if let Some(at) = self.seat.take() {
            self.machine.place(t, at);
        }
    }

    /// Makes every step up to here. They must have been read.
    fn play(&mut self, to: Ns, send: &SyncSender<Slice>) {
        while self.now < to {
            // Up to the next tick, or straight to the next step
            let tick = self.now - self.now % TICK + TICK;
            let end = tick.max(self.earliest.min(self.look_at)).min(to);
            if self.earliest < end {
                self.steps(end);
            }
            self.now = end;
            if end >= self.look_at {
                self.look(end);
            }
            if end >= self.slice_at {
                self.hand_over(send);
            }
        }
    }

    #[inline]
    fn steps(&mut self, end: Ns) {
        self.earliest = Ns::MAX;
        for i in 0..self.axes.len() {
            while let Some((t, dir)) = self.axes[i].next {
                if t >= end {
                    self.earliest = self.earliest.min(t);
                    break;
                }
                let a = &self.axes[i];
                if a.feeds || !self.dropping {
                    let (motor, microsteps) = (a.motor, a.microsteps);
                    if self.seat.is_some() && !a.feeds {
                        self.take_seat(t);
                    }
                    self.machine.step(t, motor, dir, microsteps);
                    self.last_step = t;
                }
                let a = &mut self.axes[i];
                self.boards[a.board].stepper(a.oid).pop();
                a.next = next(&mut self.boards, a);
            }
        }
    }

    fn look(&mut self, t: Ns) {
        let every = if t > self.last_step + REST { LOOK_AT_REST } else { LOOK };
        self.look_at = t - t % every + every;
        let [x, y, z] = self.machine.exact_xyz(t);
        let row = Row {
            t: t as f64 / SECOND,
            file: self.file.min(u32::MAX as u64) as u32,
            beads: self.machine.bead_count() as u32,
            at: [x, y, z, self.machine.extruder_mm()],
        };
        match &mut self.line {
            Some(line) => self.slice.rows.extend(line.add(row)),
            None => {
                self.slice.rows.push(row);
                self.line = Some(Timeline::new(row));
            }
        }
    }

    fn gather_events(&mut self) {
        for e in self.machine.take_events() {
            if self.untested {
                continue;
            }
            let mut text = state::describe(&e, &self.names);
            text[..1].make_ascii_uppercase();
            self.problem(ns(e.t), text + ".", self.file);
        }
    }

    fn hand_over(&mut self, send: &SyncSender<Slice>) {
        self.gather_events();
        self.slice_at = self.now - self.now % SLICE + SLICE;
        self.slice.t = self.now as f64 / SECOND;
        self.slice.file = self.file;
        if self.machine.bead_count() > self.handed {
            let beads = self.machine.beads().snapshot();
            let with_asked = |i| {
                let bead = beads.get(i).expect("the machine only adds beads");
                (bead, self.machine.bead_as_asked(i, bead))
            };
            self.slice.beads = (self.handed..beads.len()).map(with_asked).collect();
            self.handed = beads.len();
        }
        // If the writer has stopped, it says why itself
        let _ = send.send(std::mem::take(&mut self.slice));
    }
}

#[inline]
fn next(boards: &mut [Board], a: &Axis) -> Option<(Ns, bool)> {
    let (clock, dir) = boards[a.board].stepper(a.oid).peek()?;
    Some(((clock as f64 * a.ns) as Ns, dir))
}

/// The filament each tool was sliced for, from the slicer's settings at either end of the file.
#[derive(Default)]
struct Spools {
    materials: Vec<String>,
    colors: Vec<String>,
}

/// The settings are within this many bytes of an end.
const SETTINGS_BYTES: u64 = 256 * 1024;

impl Spools {
    fn read(gcode: &mut File, bytes: u64) -> std::io::Result<Spools> {
        use std::io::{Read, Seek, SeekFrom};
        let mut text = Vec::new();
        for from in [0, bytes.saturating_sub(SETTINGS_BYTES)] {
            gcode.seek(SeekFrom::Start(from))?;
            gcode.take(SETTINGS_BYTES).read_to_end(&mut text)?;
            text.push(b'\n');
        }
        Ok(Self::parse(&String::from_utf8_lossy(&text)))
    }

    fn parse(text: &str) -> Spools {
        let mut spools = Spools::default();
        for line in text.lines() {
            let Some((name, value)) = line.strip_prefix(';').and_then(|l| l.split_once('=')) else {
                continue;
            };
            let list = || value.split([';', ',']).map(|v| v.trim().to_string()).collect();
            match name.trim() {
                "filament_type" => spools.materials = list(),
                "filament_colour" => spools.colors = list(),
                _ => {}
            }
        }
        let is_hex = |c: &str| {
            c.strip_prefix('#').is_some_and(|h| h.len() == 6 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        };
        spools.colors.iter_mut().filter(|c| !is_hex(c)).for_each(String::clear);
        spools.materials.iter_mut().filter(|m| material(m).is_none()).for_each(String::clear);
        spools
    }

    fn known(list: &[String], tool: usize) -> Option<String> {
        list.get(tool).filter(|v| !v.is_empty()).cloned()
    }

    /// Puts the first tool's filament in the machine, as far as the file says what it is.
    fn load(&self, cfg: &mut MachineConfig) {
        let f = &mut cfg.filament;
        f.tool = 0;
        f.material = Self::known(&self.materials, 0).unwrap_or(std::mem::take(&mut f.material));
        f.color = Self::known(&self.colors, 0).unwrap_or(std::mem::take(&mut f.color));
    }

    /// As `tools` in a live frame.
    fn list(&self, cfg: &MachineConfig) -> Value {
        let n = self.materials.len().max(self.colors.len()).max(1);
        let tool = |i: usize| {
            let material = Self::known(&self.materials, i).unwrap_or(cfg.filament.material.clone());
            let color = Self::known(&self.colors, i).unwrap_or(cfg.filament.color.clone());
            (i.to_string(), json!({"material": material, "color": color, "loaded": i == 0}))
        };
        Value::Object((0..n).map(tool).collect::<Map<_, _>>())
    }
}

#[cfg(test)]
mod tests;
