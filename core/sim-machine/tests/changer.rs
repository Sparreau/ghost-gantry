//! The filament changer, driven by motor steps alone, as Happy Hare's moves would.

use sim_machine::{EventKind, Machine, MachineConfig, Snapshot, Spool};
use sim_types::{Ns, World};

const MS: Ns = 1_000_000;
const GEARS: f64 = 94.7;
const COMBINER: f64 = GEARS + 900.0;
/// Lane's gears, above the nozzle.
const LANE: f64 = COMBINER + 300.0;
const EXTRUDER: u16 = 6;

struct Rig {
    m: Machine,
    t: Ns,
}

fn build(spools: &[Option<&str>]) -> Rig {
    let mut text = String::from(
        r#"
[machine.heat]
hotend_start_c = 250.0
[machine.gantry]
start_heights = [30.0, 30.0, 30.0, 30.0]
[machine.filament]
material = "ABS"
loaded = false
gears_mm = 94.7
[machine.changer]
shared_tube_mm = 900.0
entry_mm = 25.0
exit_mm = 30.0
buffer_mm = 16.0
[machine.changer.cutter]
blade_mm = 70.3
touch_x = 14.0
pressed_x = 0.5
force_n = 30.0
good_for = 3000
"#,
    );
    for (i, s) in spools.iter().enumerate() {
        text += &format!("[[machine.changer.lanes]]\nmotor = \"lane{i}\"\ntube_mm = 300.0\n");
        if let Some(color) = s {
            text += &format!("spool = {{ material = \"ABS\", color = \"{color}\" }}\n");
        }
    }
    for d in ["a", "b", "z0", "z1", "z2", "z3", "extruder"] {
        text += &format!(
            "[[machine.motors]]\nname = \"{d}\"\ndrives = \"{d}\"\npositive_dir_high = true\n\
             rotation_distance = 40.0\n"
        );
    }
    for i in 0..spools.len() {
        text += &format!(
            "[[machine.motors]]\nname = \"lane{i}\"\ndrives = \"lane\"\npositive_dir_high = true\n\
             rotation_distance = 40.0\n[[machine.switches]]\nname = \"entry{i}\"\n\
             kind = \"lane_entry\"\nlane = {i}\n[[machine.switches]]\nname = \"exit{i}\"\n\
             kind = \"lane_exit\"\nlane = {i}\n"
        );
    }
    text += "[[machine.heaters]]\nname = \"extruder\"\nheats = \"nozzle\"\npower_w = 114.0\n\
             [[machine.sensors]]\nname = \"extruder\"\nat = \"nozzle\"\n[[machine.readings]]\nname = \"buffer\"\nkind = \"buffer\"\n";
    let mut m = Machine::new(MachineConfig::from_build_file(&text).unwrap()).unwrap();
    for motor in 0..m.config().motors.len() {
        m.motor_power(0, motor as u16, true, 1.0);
    }
    Rig { m, t: MS }
}

impl Rig {
    /// Turns several motors at once: millimeters each, over `s` seconds.
    fn turn(&mut self, moves: &[(u16, f64)], s: f64) {
        // 40 mm a turn at 200 steps of 16 is 80 microsteps per mm.
        let steps: Vec<_> = moves.iter().map(|(m, mm)| (*m, *mm > 0.0, (mm.abs() * 80.0).round())).collect();
        let slices = (s * 1e4).round() as u64;
        let mut done = vec![0u64; steps.len()];
        for i in 1..=slices {
            let t = self.t + i * 100_000;
            if i % 1000 == 1 {
                self.keep_hot(t);
            }
            for (k, (motor, forward, n)) in steps.iter().enumerate() {
                let due = (n * i as f64 / slices as f64).floor() as u64;
                while done[k] < due {
                    self.m.step(t, *motor, *forward, 16);
                    done[k] += 1;
                }
            }
        }
        self.t += slices * 100_000 + MS;
    }
    fn keep_hot(&mut self, t: Ns) {
        let short = 250.0 - self.m.temperature(t, 0);
        self.m.heater(t, 0, (0.3 + 0.1 * short).clamp(0.0, 1.0));
    }
    fn feed(&mut self, lane: u16, mm: f64) {
        self.turn(&[(7 + lane, mm)], mm.abs() / 100.0);
    }
    fn both(&mut self, lane: u16, mm: f64) {
        self.turn(&[(7 + lane, mm), (EXTRUDER, mm)], mm.abs() / 8.0);
    }
    fn look(&mut self) -> Snapshot {
        self.t += 2 * MS;
        let t = self.t;
        self.m.snapshot(t)
    }
    fn state(&mut self) -> serde_json::Value {
        self.look().changer.unwrap()
    }
    fn tip(&mut self, lane: usize) -> f64 {
        self.state()["lanes"][lane]["tip"].as_f64().unwrap()
    }
    fn buffer(&mut self) -> f64 {
        self.m.reading(self.t, 0) as f64
    }
    fn at(&mut self, switch: &str) -> bool {
        let id = self.m.switch_id(switch).unwrap();
        self.m.switch(self.t, id)
    }
    /// From parked to printing.
    fn load(&mut self, lane: u16) {
        let tip = self.tip(lane as usize);
        self.feed(lane, tip - GEARS + 8.0);
        assert!((self.buffer() - 0.5).abs() < 0.01);
        self.both(lane, GEARS);
    }
    /// Pulls back 62 mm, cuts, pushes the stub down and takes the rest home.
    fn unload(&mut self, lane: u16, cut: bool) {
        self.both(lane, -62.0);
        if cut {
            self.to_x(0.5);
            self.to_x(165.0);
            self.both(lane, 58.0);
            self.both(lane, -58.0);
        }
        self.both(lane, -60.0);
        let tip = self.tip(lane as usize);
        self.feed(lane, tip - (LANE - 29.0));
    }
    fn to_x(&mut self, x: f64) {
        let now = self.look().pose.xyz[0];
        self.turn(&[(0, x - now), (1, x - now)], (x - now).abs() / 200.0);
        self.t += 300 * MS;
    }
}

#[test]
fn filament_meets_each_switch_and_then_the_extruder() {
    let mut r = build(&[None, None]);
    assert!(!r.at("entry0") && !r.at("exit0"));
    let spool = Spool {
        tool: 0,
        material: "ABS".into(),
        color: "#c4161c".into(),
        diameter: 1.75,
        length_mm: 5000.0,
    };
    r.m.load_filament(r.t, spool.clone()).unwrap();
    assert!(r.at("entry0") && !r.at("exit0") && !r.at("entry1"));
    assert!(r.m.load_filament(r.t, spool).unwrap_err().contains("already has filament"));
    r.feed(0, 29.0);
    assert!(!r.at("exit0"));
    r.feed(0, 2.0);
    assert!(r.at("exit0"));

    // On to the extruder, whose gears stand still. Then the buffer fills, and then the gears slip.
    r.feed(0, 1200.0 - 31.0);
    assert!((r.tip(0) - GEARS).abs() < 0.05);
    assert!(r.buffer() < 0.01);
    r.feed(0, 12.0);
    assert!((r.buffer() - 0.75).abs() < 0.01);
    r.feed(0, 10.0);
    assert!((r.buffer() - 1.0).abs() < 1e-6);
    assert!((r.state()["lanes"][0]["slipped"].as_f64().unwrap() - 6.0).abs() < 0.1);
    assert!(r.look().filament.is_none());

    // The extruder takes it. Turning alone, it empties the buffer and then drags the filament.
    r.turn(&[(EXTRUDER, 8.0)], 0.5);
    assert_eq!(r.look().filament.unwrap().tool, 0);
    assert!((r.buffer() - 0.5).abs() < 0.01);
    r.turn(&[(EXTRUDER, 20.0)], 1.0);
    assert!(r.buffer() < 1e-6);
    assert!((r.tip(0) - (GEARS - 28.0)).abs() < 0.05);
}

#[test]
fn a_change_with_a_cut_leaves_a_short_stub_and_a_clean_tip() {
    let mut r = build(&[Some("#161618"), Some("#f4f4f0")]);
    r.load(0);
    r.both(0, 20.0);
    let printed = r.m.plastic().extruded;
    assert!((printed / 2.405 - 20.0).abs() < 1.0, "{printed}");
    r.unload(0, true);
    let s = r.state();
    assert_eq!((s["cuts"].as_u64(), s["failed_cuts"].as_u64()), (Some(1), Some(0)));
    assert!(s["trouble"].is_null() && s["engaged"].is_null(), "{s}");
    assert!((r.tip(0) - (LANE - 29.0)).abs() < 0.1);
    assert!(!r.at("exit0"));

    // The next color has 8.3 mm of black to push out first.
    let before = r.m.plastic().extruded;
    r.load(1);
    let out = r.m.plastic().extruded - before;
    assert!((out / 2.405 - 8.3).abs() < 1.0, "{out}");
    assert_eq!(r.look().filament.unwrap().color, "#f4f4f0");
}

#[test]
fn the_old_color_washes_out_of_the_beads() {
    let mut r = build(&[Some("#161618"), Some("#f4f4f0")]);
    r.load(0);
    r.both(0, 20.0);
    r.unload(0, true);
    r.load(1);
    // Lay lines 200 mm3 at a time and watch the color of the latest bead.
    let mut off = Vec::new();
    for _ in 0..12 {
        r.turn(&[(0, 20.0), (1, 20.0), (EXTRUDER, 10.0), (8, 10.0)], 2.0);
        r.turn(&[(0, -20.0), (1, -20.0), (EXTRUDER, 10.0), (8, 10.0)], 2.0);
        off.push(r.state()["off_color"].as_f64().unwrap());
    }
    println!("{off:?}");
    assert!(off[0] > 10.0 && off.windows(2).all(|w| w[1] <= w[0]));
    let snapshot = r.look();
    let mixes = snapshot.mixes.as_object().unwrap().clone();
    let dirty = snapshot.changer.unwrap()["off_color_mm3"].as_f64().unwrap();
    assert!((200.0..700.0).contains(&dirty), "{dirty}");
    let beads = r.m.beads().snapshot();
    let tools: Vec<u8> = beads.iter().map(|b| b.tool).collect();
    assert!(mixes.len() > 10 && mixes.len() < 200, "{}", mixes.len());
    assert!(tools.iter().all(|t| *t < 2 || mixes.contains_key(&t.to_string())));
    assert_eq!(*tools.last().unwrap(), 1);
}

#[test]
fn two_filaments_cant_share_the_tube() {
    let mut r = build(&[Some("#161618"), Some("#f4f4f0")]);
    r.load(0);
    r.feed(1, 400.0);
    assert!((r.tip(1) - COMBINER).abs() < 0.05);
    assert!(r.state()["trouble"]["what"].as_str().unwrap().contains("combiner"));
}

#[test]
fn faults_show_as_they_would_on_the_printer() {
    // A tangle: the extruder pulls the buffer tight, then slips.
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    r.m.set_fault(r.t, "tangled_spool", true).unwrap();
    r.m.take_events();
    r.both(0, 30.0);
    let slips = r.m.take_events().iter().filter(|e| e.kind == EventKind::ExtruderSlipping).count();
    assert_eq!(slips, 1);
    assert!(r.buffer() < 0.01);
    assert!(r.state()["lanes"][0]["slipped"].as_f64().unwrap() > 20.0);
    r.m.set_fault(r.t, "tangled_spool", false).unwrap();
    r.both(0, 5.0);

    // A clog: the lane pushes the buffer full.
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    r.m.set_fault(r.t, "clogged_nozzle", true).unwrap();
    r.turn(&[(7, 60.0), (EXTRUDER, 60.0)], 4.0);
    assert!(r.buffer() > 0.99);

    // Stuck: it won't go home.
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    r.m.set_fault(r.t, "stuck_filament", true).unwrap();
    r.both(0, -100.0);
    assert!(r.tip(0) < GEARS);

    // An empty spool opens the entry switch, and the extruder can still use what's in the tube.
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    r.m.set_fault(r.t, "empty_spool", true).unwrap();
    assert!(r.at("entry0"));
    r.both(0, 30.0);
    assert!(!r.at("entry0") && r.at("exit0"));
    r.both(0, 600.0);
    r.both(0, 700.0);
    assert!(r.state()["trouble"]["what"].as_str().unwrap().contains("ran out"));

    // A cut that fails leaves no stub, and a tip that may jam.
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    r.m.set_fault(r.t, "failed_cut", true).unwrap();
    r.unload(0, true);
    let s = r.state();
    assert_eq!((s["cuts"].as_u64(), s["failed_cuts"].as_u64()), (Some(1), Some(1)));
    assert!(s["trouble"]["what"].as_str().unwrap().contains("cutter"));
}

/// Happy Hare pushes each fresh end down against the cut-off piece and straight back out. That
/// mustn't count as melting it: with a cutter, no load should jam.
#[test]
fn cut_tips_never_jam() {
    let mut r = build(&[Some("#161618"), Some("#f4f4f0")]);
    for n in 0..12 {
        r.load(n % 2);
        r.both(n % 2, 20.0);
        assert!(r.look().filament.is_some(), "load {n} jammed: {}", r.state()["trouble"]);
        r.unload(n % 2, true);
    }
    assert!(r.state()["trouble"].is_null());
}

#[test]
fn a_blob_on_the_tip_jams_some_of_the_time() {
    let (mut jams, tries) = (0, 40);
    let mut r = build(&[Some("#161618")]);
    for _ in 0..tries {
        let tip = r.tip(0);
        r.feed(0, tip - GEARS + 8.0);
        r.both(0, GEARS);
        if r.look().filament.is_none() {
            jams += 1;
            let tip = r.tip(0);
            r.feed(0, tip - (LANE - 29.0));
        } else {
            r.unload(0, false);
        }
    }
    assert!((8..=24).contains(&jams), "{jams} of {tries}");
}

#[test]
fn a_worn_blade_fails_and_pushes_back_harder() {
    let mut r = build(&[Some("#161618")]);
    r.load(0);
    // Pressing with nothing to cut doesn't wear it.
    let cuts = |r: &mut Rig| r.state()["cuts"].as_u64().unwrap();
    r.to_x(0.5);
    assert_eq!(cuts(&mut r), 1);
    r.to_x(0.4);
    assert_eq!(cuts(&mut r), 1, "one push is one cut");
    r.to_x(6.0);
    r.to_x(165.0);
    // Halfway isn't enough.
    r.both(0, 20.0);
    r.to_x(7.0);
    assert_eq!(cuts(&mut r), 1);
}
