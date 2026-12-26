//! What the browser sees: takes a picture of the machine every 16 ms of simulated time, keeps
//! the last minutes, and carries out the page's commands. `server.rs` sends it all.

use crate::line_types::{LineTypes, News};
use crate::machine::Shared;
use crate::moonraker::{Klipper, Moonraker};
use serde_json::{json, Map, Value};
use sim_boards::Bus;
use sim_machine::config::MATERIALS;
use sim_machine::{
    Bead, BeadSnapshot, Event, EventKind, Machine, Names, Parts, Snapshot, Spool, TRACK_NS,
};
use sim_types::Ns;
use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Between two frames. A whole number of `TRACK_NS`, so each frame is for exactly its own time.
pub const FRAME_NS: Ns = 8 * TRACK_NS;
/// How far back frames can be sent again, and how many of them are kept: one in two.
pub const HISTORY_S: u64 = 300;
const HISTORY_EVERY: u64 = 2;
/// Frames kept whole, with their track and beads: about two seconds.
const RECENT: usize = 125;
/// Displays and drivers have much to say and change slowly.
const DISPLAY_EVERY: u64 = 6;

pub struct Moment {
    number: u64,
    pub snapshot: Snapshot,
    pub beads: Option<BeadSnapshot>,
    leds: Arc<Value>,
    displays: Arc<Value>,
    tones: Arc<Value>,
    drivers: Arc<Value>,
    faults: Arc<Value>,
    tools: Arc<Value>,
    parts: Option<Arc<Value>>,
    klipper: Arc<Klipper>,
    /// Simulated seconds per real second lately.
    pace: f64,
}

impl Moment {
    pub fn t(&self) -> Ns {
        self.snapshot.t
    }

    /// A whole frame, without `track`.
    pub fn frame(&self, names: &Names) -> Map<String, Value> {
        let mut f = self.snapshot.frame(names, false);
        f.insert("type".into(), "frame".into());
        f.insert("leds".into(), (*self.leds).clone());
        f.insert("displays".into(), (*self.displays).clone());
        if self.tones.as_object().is_some_and(|t| !t.is_empty()) {
            f.insert("tones".into(), (*self.tones).clone());
        }
        f.insert("drivers".into(), (*self.drivers).clone());
        f.insert("faults".into(), (*self.faults).clone());
        f.insert("tools".into(), (*self.tools).clone());
        f.insert("pace".into(), json!(self.pace));
        if let Some(parts) = &self.parts {
            f.insert("parts".into(), (**parts).clone());
        }
        if !self.klipper.targets.is_empty() {
            f.insert("targets".into(), Value::Object(self.klipper.targets.clone()));
        }
        if let Some(print) = &self.klipper.print {
            f.insert("print".into(), print.clone());
        }
        f.insert("laying".into(), json!(self.snapshot.open_bead.as_ref().and_then(laying)));
        f
    }
}

/// The unfinished bead. The machine opens one before it has a size, and that isn't worth drawing.
fn laying(b: &Bead) -> Option<Value> {
    let [x, y, z] = b.start;
    (b.width_um > 0 && b.height_um > 0)
        .then(|| json!([x, y, z, b.width_um, b.height_um, b.temp_c10, b.tool, b.kind]))
}

/// A command from a page, and where its answer goes.
pub struct Command {
    pub message: Value,
    pub reply: Sender<Answer>,
}

/// More for the reply than that it worked, or why it didn't.
pub type Answer = Result<Map<String, Value>, String>;

/// What the connections share.
pub struct Hub {
    pub names: Names,
    hello: Map<String, Value>,
    pub moonraker: Option<Moonraker>,
    kept: Mutex<Kept>,
}

#[derive(Default)]
struct Kept {
    recent: VecDeque<Arc<Moment>>,
    history: VecDeque<Arc<Moment>>,
}

impl Hub {
    pub fn hello(&self) -> Value {
        let mut hello = self.hello.clone();
        if let Some(m) = self.kept.lock().unwrap().recent.back() {
            let pose = &m.snapshot.pose;
            hello.insert("t".into(), json!(m.t() as f64 * 1e-9));
            hello.insert("beads".into(), json!({"plate": pose.plate, "count": pose.beads}));
        }
        Value::Object(hello)
    }

    /// Everything after `t`, oldest first.
    pub fn after(&self, t: Option<Ns>) -> Vec<Arc<Moment>> {
        after(&self.kept.lock().unwrap().recent, t)
    }

    pub fn history_after(&self, t: Ns) -> Vec<Arc<Moment>> {
        after(&self.kept.lock().unwrap().history, Some(t))
    }
}

fn after(moments: &VecDeque<Arc<Moment>>, t: Option<Ns>) -> Vec<Arc<Moment>> {
    let from = t.map_or(0, |t| moments.partition_point(|m| m.t() <= t));
    moments.range(from..).cloned().collect()
}

pub struct About {
    pub printer: String,
    pub build: String,
    pub structure: Option<String>,
    pub leds: Vec<String>,
    pub displays: Vec<String>,
    pub beepers: Vec<String>,
    /// The motor drivers, each named after its motor.
    pub drivers: Vec<String>,
    /// None if the printer has no list of parts: then none can be swapped.
    pub parts: Option<Parts>,
}

/// The simulation's side.
pub struct Publisher {
    pub hub: Arc<Hub>,
    machine: Shared,
    commands: Receiver<Command>,
    about: About,
    number: u64,
    displays: Arc<Value>,
    drivers: Arc<Value>,
    tools: BTreeMap<u8, Tool>,
    plate: u32,
    lines: Option<Lines>,
    /// Slots whose part isn't the real printer's.
    parts: Option<Arc<Value>>,
    pace: Pace,
}

/// How fast simulated time has been passing.
#[derive(Default)]
struct Pace {
    /// When some of the last frames were made, by the PC's clock and in simulated time.
    seen: VecDeque<(Instant, Ns)>,
}

impl Pace {
    /// Long enough that a hiccup hardly shows, and short enough to follow the PC's load.
    const OVER: Duration = Duration::from_secs(3);

    /// Simulated seconds per real second over the last few seconds, to two digits. 1 until it's known.
    fn at(&mut self, now: Instant, t: Ns) -> f64 {
        self.seen.push_back((now, t));
        // Keep one from before that, to measure the whole stretch
        while self.seen.get(1).is_some_and(|s| now - s.0 >= Pace::OVER) {
            self.seen.pop_front();
        }
        let (then, t0) = self.seen[0];
        let real = now - then;
        if real < Pace::OVER {
            return 1.0;
        }
        ((t - t0) as f64 * 1e-7 / real.as_secs_f64()).round() / 100.0
    }
}

/// Gives each finished bead its line type before any page can read it.
struct Lines {
    news: Receiver<News>,
    types: LineTypes,
    /// The plate, and how many of its beads are done.
    done: (u32, usize),
    reported: bool,
}

impl Lines {
    fn label(&mut self, m: &mut Machine, snapshot: &mut Snapshot) {
        for news in self.news.try_iter() {
            self.reported &= !matches!(news, News::NewFile);
            self.types.hear(news);
        }
        let beads = m.beads().snapshot();
        if self.done.0 != beads.plate {
            self.done = (beads.plate, 0);
        }
        for i in self.done.1..beads.len() {
            let bead = beads.get(i).expect("the machine only adds beads");
            let kind = self.types.label(&m.bead_as_asked(i, bead));
            if kind != bead.kind {
                m.set_bead_kind(i, kind);
            }
        }
        self.done.1 = beads.len();
        if let Some(open) = &mut snapshot.open_bead {
            open.kind = self.types.peek(open);
        }
        if self.types.is_over() && !self.reported {
            self.reported = true;
            let c = self.types.counts;
            eprintln!(
                "simd: line types: {} beads lie on a line of the file, {} got the type at their \
                 place in it, {} are purge, {} unknown; {} jumps",
                c.matched, c.by_place, c.purge, c.left, c.jumps
            );
        }
    }
}

#[derive(Clone, PartialEq, serde::Serialize)]
struct Tool {
    material: String,
    color: String,
    loaded: bool,
}

/// `{"name": status, ...}` of these devices.
fn statuses(bus: &Bus, names: &[String]) -> Value {
    let status = |name: &String| {
        let device = bus.devices().find(|d| d.name() == name)?;
        Some((name.clone(), serde_json::from_str(&device.status_json()?).ok()?))
    };
    Value::Object(names.iter().filter_map(status).collect())
}

/// The tone each beeper plays, in hertz, or 0.
fn tones(bus: &Bus, names: &[String]) -> Value {
    let all = statuses(bus, names).as_object().cloned().unwrap_or_default();
    let hz = |s: &Value| (s["hz"].as_f64().unwrap_or(0.0) * 10.0).round() / 10.0;
    Value::Object(all.iter().map(|(name, s)| (name.clone(), json!(hz(s)))).collect())
}

/// What each motor's driver is set to, and what's wrong with it.
fn drivers(bus: &Bus, names: &[String]) -> Value {
    let hundredths = |amps: &Value| json!(amps.as_f64().map(|a| (a * 100.0).round() / 100.0));
    let all = statuses(bus, names).as_object().cloned().unwrap_or_default();
    let one = |s: &Value| {
        let trouble = match s["fault"].as_str().unwrap_or("none") {
            "none" => Value::Null,
            "uart_open" => json!("Its data wire is loose"),
            "overtemperature" => json!("It's too hot and shut itself off"),
            "open_load" => json!("A motor wire is loose"),
            other => json!(other),
        };
        json!({
            "on": s["enabled"], "run": hundredths(&s["run_amps"]), "hold": hundredths(&s["hold_amps"]),
            "microsteps": s["microsteps"], "trouble": trouble,
        })
    };
    Value::Object(all.iter().map(|(name, s)| (name.clone(), one(s))).collect())
}

fn random_session() -> std::io::Result<String> {
    use std::io::Read;
    let mut bytes = [0; 8];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The part of `hello` that a quick look has too: which printer this is.
pub fn introduce(
    printer: &str,
    build: &str,
    structure: Option<&str>,
    m: &Machine,
) -> Map<String, Value> {
    let (names, [front_left, rear_right]) = (m.names(), m.config().gantry.corners);
    let ([left, front], [right, rear]) = (front_left, rear_right);
    let top_speeds: Map<String, Value> =
        m.config().fans.iter().map(|f| (f.name.clone(), json!(f.max_rps))).collect();
    let hello = json!({
        "type": "hello",
        "protocol": 1,
        "printer": printer,
        "build": build,
        "structure": structure,
        "units": {"length": "mm", "temp": "C", "time": "s"},
        "t": 0.0,
        "motors": names.motors,
        "heaters": names.heaters,
        "sensors": names.sensors,
        "fans": names.fans,
        "fan_rps": top_speeds,
        "corners": [[left, front], [left, rear], [right, rear], [right, front]],
        "beads": {"plate": 0, "count": 0},
    });
    let Value::Object(mut hello) = hello else { unreachable!("it's an object") };
    hello.retain(|_, v| !v.is_null());
    hello
}

impl Publisher {
    pub fn new(
        machine: Shared,
        bus: &Bus,
        about: About,
        moonraker: Option<Moonraker>,
        commands: Receiver<Command>,
    ) -> std::io::Result<Publisher> {
        let (names, mut hello) = {
            let m = machine.lock();
            let structure = about.structure.as_deref();
            (m.names(), introduce(&about.printer, &about.build, structure, &m))
        };
        let mut controls =
            vec!["load_filament", "unload_filament", "change_plate", "clear_bed", "device", "fault"];
        if moonraker.is_some() {
            controls.insert(0, "stop");
        }
        if about.parts.is_some() {
            controls.push("swap_part");
        }
        let per = |all: Value, f: fn(&Value) -> Value| -> Value {
            let all = all.as_object().cloned().unwrap_or_default();
            Value::Object(all.into_iter().map(|(name, s)| (name, f(&s))).collect())
        };
        let materials: Map<String, Value> =
            MATERIALS.iter().map(|m| (m.name.into(), json!(m.usual_c))).collect();
        let more = json!({
            "session": random_session()?,
            "leds": per(statuses(bus, &about.leds), |s| json!(s.as_array().map_or(0, Vec::len))),
            "displays": per(statuses(bus, &about.displays), |s| json!([s["width"], s["height"]])),
            "history": HISTORY_S,
            "controls": controls,
            "materials": materials,
        });
        let Value::Object(more) = more else { unreachable!() };
        hello.extend(more);
        let hub = Arc::new(Hub { names, hello, moonraker, kept: Default::default() });
        let (displays, drivers) = (Arc::new(Value::Null), Arc::new(Value::Null));
        let tools = BTreeMap::new();
        let parts = about.parts.as_ref().map(|p| Arc::new(json!(p.changed())));
        let (number, plate, lines) = (0, 0, None);
        let pace = Pace::default();
        Ok(Publisher {
            hub, machine, commands, about, number, displays, drivers, tools, plate, lines, parts, pace,
        })
    }

    /// From now on, beads get the types of the lines in this file.
    pub fn follow_file(&mut self, news: Receiver<News>) {
        let (types, done) = (LineTypes::default(), (0, 0));
        self.lines = Some(Lines { news, types, done, reported: true });
    }

    /// Call this every `FRAME_NS`, and nothing else may call `Machine::snapshot`.
    pub fn publish(&mut self, t: Ns, bus: &mut Bus) {
        let (snapshot, beads, events, faults) = {
            let mut m = self.machine.lock();
            let mut snapshot = m.snapshot(t);
            if let Some(lines) = &mut self.lines {
                lines.label(&mut m, &mut snapshot);
            }
            (snapshot, m.beads().snapshot(), m.take_events(), json!(m.faults()))
        };
        for e in events {
            eprintln!("simd: at {:.3} s {}", e.t, describe(&e, &self.hub.names));
        }
        self.note_tools(&snapshot);
        if self.number % DISPLAY_EVERY == 0 {
            let displays = statuses(bus, &self.about.displays);
            if displays != *self.displays {
                self.displays = Arc::new(displays);
            }
            let drivers = drivers(bus, &self.about.drivers);
            if drivers != *self.drivers {
                self.drivers = Arc::new(drivers);
            }
        }
        let klipper = self.hub.moonraker.as_ref().map(Moonraker::latest).unwrap_or_default();
        let moment = Arc::new(Moment {
            number: self.number,
            snapshot,
            beads: Some(beads),
            leds: Arc::new(statuses(bus, &self.about.leds)),
            displays: self.displays.clone(),
            tones: Arc::new(tones(bus, &self.about.beepers)),
            drivers: self.drivers.clone(),
            faults: Arc::new(faults),
            tools: Arc::new(json!(self.tools)),
            parts: self.parts.clone(),
            klipper,
            pace: self.pace.at(Instant::now(), t),
        });
        self.number += 1;
        self.keep(moment);
        // Last, so that a frame and its beads are always from the same plate
        while let Ok(c) = self.commands.try_recv() {
            // The page may have left before its answer came
            let answer = self.command(t, bus, &c.message);
            let _ = c.reply.send(answer);
        }
    }

    fn keep(&self, moment: Arc<Moment>) {
        let mut kept = self.hub.kept.lock().unwrap();
        if moment.number % HISTORY_EVERY == 0 {
            let light = Moment {
                number: moment.number,
                snapshot: Snapshot { track: Vec::new(), ..moment.snapshot.clone() },
                beads: None,
                leds: moment.leds.clone(),
                displays: moment.displays.clone(),
                tones: moment.tones.clone(),
                drivers: moment.drivers.clone(),
                faults: moment.faults.clone(),
                tools: moment.tools.clone(),
                parts: moment.parts.clone(),
                klipper: moment.klipper.clone(),
                pace: moment.pace,
            };
            let oldest = moment.t().saturating_sub(HISTORY_S * 1_000_000_000);
            while kept.history.front().is_some_and(|m| m.t() < oldest) {
                kept.history.pop_front();
            }
            kept.history.push_back(Arc::new(light));
        }
        if kept.recent.len() == RECENT {
            kept.recent.pop_front();
        }
        kept.recent.push_back(moment);
    }

    /// Beads only carry a tool number, so remember what each tool held on this plate.
    fn note_tools(&mut self, s: &Snapshot) {
        for tool in self.tools.values_mut() {
            tool.loaded = false;
        }
        if s.pose.plate != self.plate {
            self.plate = s.pose.plate;
            self.tools.clear();
        }
        if let Some(Spool { tool, material, color, .. }) = &s.filament {
            let (material, color) = (material.clone(), color.clone());
            self.tools.insert(*tool, Tool { material, color, loaded: true });
        }
    }

    fn command(&mut self, t: Ns, bus: &mut Bus, c: &Value) -> Answer {
        if c["do"] == "swap_part" {
            return self.swap_part(t, c);
        }
        self.plain_command(t, bus, c).map(|()| Map::new())
    }

    fn swap_part(&mut self, t: Ns, c: &Value) -> Answer {
        let text = |key: &str| c[key].as_str().ok_or(format!("The command needs \"{key}\"."));
        let (slot, part) = (text("slot")?, text("part")?);
        let parts = self.about.parts.as_mut().ok_or(
            "Nobody has written down this printer's parts yet, so none can be swapped.",
        )?;
        let klipper = self.hub.moonraker.as_ref().map(Moonraker::latest).unwrap_or_default();
        if klipper.is_printing() {
            return Err("A print is running. Let it finish or cancel it first.".into());
        }
        let settings = klipper.settings.as_deref();
        let swapped = parts.swap(&mut self.machine.lock(), t, slot, part, settings)?;
        self.parts = Some(Arc::new(json!(parts.changed())));
        let Value::Object(more) = json!(swapped) else { unreachable!("it's a struct") };
        Ok(more)
    }

    /// The commands whose answer is only that they worked.
    fn plain_command(&self, t: Ns, bus: &mut Bus, c: &Value) -> Result<(), String> {
        let text = |key: &str| {
            c[key].as_str().map(str::to_string).ok_or(format!("The command needs \"{key}\"."))
        };
        let tool = || match &c["tool"] {
            Value::Null => Ok(0),
            tool => tool
                .as_u64()
                .and_then(|n| u8::try_from(n).ok())
                .ok_or(format!("{tool} isn't a tool number.")),
        };
        let number = |key: &str, default: f64| match &c[key] {
            Value::Null => Ok(default),
            v => v.as_f64().ok_or(format!("\"{key}\" must be a number.")),
        };
        match c["do"].as_str().unwrap_or_default() {
            "load_filament" => {
                let usual = self.machine.lock().config().filament.clone();
                let spool = Spool {
                    tool: tool()?,
                    material: text("material")?,
                    color: text("color")?,
                    diameter: number("diameter", usual.diameter_mm)?,
                    length_mm: number("length_mm", usual.length_mm)?,
                };
                self.machine.lock().load_filament(t, spool)
            }
            "unload_filament" => self.machine.lock().unload_filament(t, tool()?),
            "change_plate" => self.machine.lock().change_plate(t, &text("plate_type")?),
            "clear_bed" => self.machine.lock().clear_bed(t),
            "fault" => {
                let on = c["on"].as_bool().ok_or("\"on\" must be true or false.")?;
                self.machine.lock().set_fault(t, &text("name")?, on)
            }
            "device" => {
                let name = text("name")?;
                let command = match &c["command"] {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                bus.with_device(t, &name, |d, t, w| d.control(t, &command, w))
                    .ok_or(format!("There is no device called \"{name}\"."))?
            }
            other => Err(format!("The simulator can't do \"{other}\".")),
        }
    }
}

pub fn describe(e: &Event, names: &Names) -> String {
    let motor = |id: u16| names.motors.get(id as usize).map_or("a motor", |n| n);
    match e.kind {
        EventKind::HitFrame { axis } => format!("the toolhead hit the end of {axis}"),
        EventKind::HitBed => "the nozzle was driven into the bed".into(),
        EventKind::ExtruderSlipping => "the extruder is grinding the filament".into(),
        EventKind::FilamentRanOut => "the filament ran out".into(),
        EventKind::HeatCreep => "heat creep jammed the hotend".into(),
        EventKind::StepsWhileOff { motor: m } => {
            format!("{} got steps while its driver was off", motor(m))
        }
        EventKind::LostSteps { motor: m } => format!("{} lost steps", motor(m)),
        EventKind::Crashed { axis } => format!("the toolhead ran into something along {axis}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::build_file::BuildFile;
    use std::sync::mpsc::channel;

    /// A printer without its boards: the devices and the machine, with nothing driving them.
    fn printer() -> (Publisher, Bus, Sender<Command>) {
        printer_with("tests/fixtures/modded")
    }

    /// `folder` is where its list of parts should be.
    fn printer_with(folder: &str) -> (Publisher, Bus, Sender<Command>) {
        let text = include_str!("../../../tests/fixtures/modded/build.toml");
        let build = BuildFile::parse(text).unwrap();
        let machine = Shared::new(sim_machine::Machine::from_build_file(text).unwrap());
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let parts = Parts::load(&repo.join("catalog"), &repo.join(folder), machine.lock().config());
        let bus = Bus::new(2, build.devices().unwrap(), Box::new(machine.clone()));
        let about = About {
            printer: "SIM modded".into(),
            build: "modded".into(),
            structure: None,
            leds: build.devices_of("neopixel"),
            displays: build.devices_of("uc1701"),
            beepers: build.devices_of("beeper"),
            drivers: build.devices_of("tmc2209"),
            parts: parts.ok(),
        };
        let (send, commands) = channel();
        let publisher = Publisher::new(machine, &bus, about, None, commands).unwrap();
        (publisher, bus, send)
    }

    fn run(p: &mut Publisher, bus: &mut Bus, frames: std::ops::Range<u64>) {
        for n in frames {
            p.publish(n * FRAME_NS, bus);
        }
    }

    #[test]
    fn hello_describes_the_printer() {
        let (p, ..) = printer();
        let hello = p.hub.hello();
        assert_eq!(hello["leds"], json!({"fysetc_mini12864": 3, "sb_leds": 3}));
        assert_eq!(hello["displays"], json!({"mini12864": [128, 64]}));
        assert_eq!(hello["fan_rps"]["hotend_fan"], json!(200.0));
        let corners = json!([[-60.0, -10.0], [-60.0, 400.0], [390.0, 400.0], [390.0, -10.0]]);
        assert_eq!(hello["corners"], corners);
        assert_eq!(hello["motors"].as_array().unwrap().len(), 7);
        assert_eq!(hello["materials"]["ABS"], json!(255.0));
        // Nothing to say isn't said, and there's no stop button without Klipper
        assert!(hello.get("structure").is_none());
        assert!(!hello["controls"].as_array().unwrap().contains(&json!("stop")));
        assert!(hello["controls"].as_array().unwrap().contains(&json!("swap_part")));
    }

    #[test]
    fn frames_are_exact_and_tracks_join_up() {
        let (mut p, mut bus, _send) = printer();
        run(&mut p, &mut bus, 0..10);
        let all = p.hub.after(None);
        assert_eq!(all.len(), 10);
        assert_eq!(all[9].frame(&p.hub.names)["t"], json!(0.144));
        assert_eq!(all[9].frame(&p.hub.names)["tones"], json!({"beeper": 0.0}));
        let news = p.hub.after(Some(4 * FRAME_NS));
        assert_eq!(news.len(), 5);
        let samples: usize = news.iter().map(|m| m.snapshot.track.len()).sum();
        assert_eq!(samples as u64, 5 * FRAME_NS / TRACK_NS);
    }

    #[test]
    fn frames_carry_the_faults_and_the_drivers() {
        let (mut p, mut bus, send) = printer();
        let (reply, _answer) = channel();
        let message = json!({"do": "fault", "name": "tap_stuck", "on": true});
        send.send(Command { message, reply }).unwrap();
        run(&mut p, &mut bus, 0..2);
        let frames: Vec<_> = p.hub.after(None).iter().map(|m| m.frame(&p.hub.names)).collect();
        let known = p.machine.lock().faults().len();
        let on = |f: &Map<String, Value>| {
            let all = f["faults"].as_array().unwrap().clone();
            assert_eq!(all.len(), known);
            all.iter().filter(|f| f["on"] == true).map(|f| f["title"].clone()).collect::<Vec<_>>()
        };
        assert!(on(&frames[0]).is_empty());
        assert_eq!(on(&frames[1]), [json!("Tap never triggers")]);
        let x = &frames[1]["drivers"]["stepper_x"];
        assert_eq!((&x["on"], &x["trouble"]), (&json!(false), &Value::Null));
        assert!(x["run"].as_f64().unwrap() > 0.0);
        assert_eq!(frames[1]["drivers"].as_object().unwrap().len(), 7);
    }

    #[test]
    fn pace_follows_the_pc_and_forgets() {
        let (mut pace, start) = (Pace::default(), Instant::now());
        let mut at = |real_ms: u64, t_ms: u64| {
            pace.at(start + Duration::from_millis(real_ms), t_ms * 1_000_000)
        };
        for ms in (0..3000).step_by(16) {
            assert_eq!(at(ms, ms), 1.0);
        }
        // Two real seconds for each simulated one, until nothing else is left in view
        let slow: Vec<f64> = (3000..9000).step_by(32).map(|ms| at(ms, 3000 + (ms - 3000) / 2)).collect();
        assert!(slow.windows(2).all(|w| w[1] <= w[0] + 0.011), "{slow:?}");
        assert_eq!(*slow.last().unwrap(), 0.5);
        // A stop of ten seconds shows, and is forgotten
        assert!(at(19_000, 6000) < 0.2);
        for ms in (16..4000).step_by(16) {
            at(19_000 + ms, 6000 + ms);
        }
        assert_eq!(at(23_000, 10_000), 1.0);
    }

    #[test]
    fn a_bead_without_a_size_is_not_shown() {
        let (width_um, height_um, temp_c10) = (450, 200, 2100);
        let (start, end) = ([1.0, 2.0, 0.5], [3.0, 2.0, 0.5]);
        let bead = Bead { start, end, width_um, height_um, temp_c10, tool: 1, kind: 0 };
        assert_eq!(laying(&bead), Some(json!([1.0, 2.0, 0.5, 450, 200, 2100, 1, 0])));
        assert_eq!(laying(&Bead { width_um: 0, height_um: 0, ..bead }), None);
    }

    #[test]
    fn history_is_thinner_and_bounded() {
        let (mut p, mut bus, _send) = printer();
        let seconds = |s: u64| s * 1_000_000_000 / FRAME_NS;
        run(&mut p, &mut bus, 0..seconds(HISTORY_S + 20));
        assert_eq!(p.hub.after(None).len(), RECENT);
        let history = p.hub.history_after(0);
        let kept = seconds(HISTORY_S) / HISTORY_EVERY;
        assert!(history.len() as u64 >= kept && history.len() as u64 <= kept + 2);
        assert!(history.windows(2).all(|w| w[1].t() - w[0].t() == HISTORY_EVERY * FRAME_NS));
        assert!(history.iter().all(|m| m.beads.is_none() && m.snapshot.track.is_empty()));
    }

    #[test]
    fn commands_are_answered() {
        let (mut p, mut bus, send) = printer();
        run(&mut p, &mut bus, 0..2);
        let mut n = 2;
        let mut ask = |message: Value| {
            let (reply, answer) = channel();
            send.send(Command { message, reply }).unwrap();
            run(&mut p, &mut bus, n..n + 2);
            n += 2;
            let last = p.hub.after(None).pop().unwrap();
            let pose = last.snapshot.pose.clone();
            assert_eq!(last.beads.as_ref().unwrap().plate, pose.plate);
            (answer.try_recv().unwrap(), pose.plate, json!(p.tools))
        };
        let (before, tools) = (0, json!({"0": {"material": "ASA", "color": "#1c1c1e", "loaded": true}}));
        for (command, reason) in [
            (json!({"do": "dance"}), "can't do \"dance\""),
            (json!({"do": "load_filament", "tool": 0}), "needs \"material\""),
            (json!({"do": "load_filament", "tool": 300}), "300 isn't a tool number"),
            (json!({"do": "fault", "name": "tap_stuck"}), "must be true or false"),
            (json!({"do": "device", "name": "toaster"}), "no device called \"toaster\""),
        ] {
            let (answer, plate, _) = ask(command);
            let error = answer.unwrap_err();
            assert!(error.contains(reason), "{error}");
            assert_eq!(plate, before);
        }
        let done = Ok(Map::new());
        assert_eq!(ask(json!({"do": "device", "name": "knob", "command": {"turn": 1}})).0, done);
        assert_eq!(ask(json!({"do": "fault", "name": "tap_stuck", "on": true})).0, done);
        // What's loaded stays when the bed is cleared
        assert_eq!(ask(json!({"do": "clear_bed"})), (done, 1, tools));
    }

    #[test]
    fn without_a_list_of_parts_everything_but_swaps_works() {
        let (mut p, mut bus, send) = printer_with("printers/nosuch");
        assert!(!p.hub.hello()["controls"].as_array().unwrap().contains(&json!("swap_part")));
        let (reply, answer) = channel();
        let message = json!({"do": "swap_part", "slot": "extruder", "part": "orbiter-2"});
        send.send(Command { message, reply }).unwrap();
        run(&mut p, &mut bus, 0..2);
        assert!(answer.try_recv().unwrap().unwrap_err().contains("written down"));
        assert!(!p.hub.after(None).pop().unwrap().frame(&p.hub.names).contains_key("parts"));
    }

    #[test]
    fn a_swap_is_answered_in_full_and_shows_in_the_frames() {
        let (mut p, mut bus, send) = printer();
        run(&mut p, &mut bus, 0..2);
        let ask = |p: &mut Publisher, bus: &mut Bus, n: u64, slot: &str, part: &str| {
            let (reply, answer) = channel();
            let message = json!({"do": "swap_part", "slot": slot, "part": part});
            send.send(Command { message, reply }).unwrap();
            run(p, bus, n..n + 2);
            let last = p.hub.after(None).pop().unwrap();
            (answer.try_recv().unwrap(), last.frame(&p.hub.names)["parts"].clone())
        };
        let (answer, parts) = ask(&mut p, &mut bus, 2, "build", "a4t-g2");
        assert!(answer.unwrap_err().contains("Unload it first"));
        assert_eq!(parts, json!({}));
        let (answer, parts) = ask(&mut p, &mut bus, 4, "idler-left", "bfi-24-front-idler-left");
        let answer = answer.unwrap();
        println!("{answer:?}");
        assert!(answer["changed"].is_array() && answer["notes"].is_array() && answer["config"].is_array());
        assert_eq!(parts, json!({"idler-left": "bfi-24-front-idler-left"}));
    }
}
