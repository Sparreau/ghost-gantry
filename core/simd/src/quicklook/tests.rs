use super::batch::tests::{block, DICTIONARY, M};
use super::output::tests::{folder, read};
use super::*;
use sim_machine::kind;
use std::fs;

/// What batch mode would leave behind for a printer whose boards both run at 1 MHz here.
struct Written {
    folder: PathBuf,
    notes: String,
    main: Vec<u8>,
    head: Vec<u8>,
    /// What Klipper ended with.
    code: u8,
}

/// Klipper's numbers for the steppers, by the build file's step pins.
const MAIN: [&str; 6] = ["PF13", "PG0", "PF11", "PG4", "PF9", "PC13"];
const USB: &str = "/dev/serial/by-id/usb-Klipper_stm32f446xx_AA0102030405060708090A0B-if00";

impl Written {
    fn new(name: &str) -> Written {
        let mut notes = format!(
            "[\"board\", \"mcu\", \"{USB}\", null]\n\
             [\"board\", \"EBBCan\", null, \"c0ffee240001\"]\n"
        );
        for (oid, pin) in MAIN.iter().enumerate() {
            notes += &format!("[\"stepper\", \"mcu\", {oid}, \"{pin}\", 16, 0.8]\n");
        }
        notes += "[\"stepper\", \"EBBCan\", 3, \"PD0\", 16, 0.5]\n[\"ready\"]\n";
        Written { folder: folder(name), notes, main: Vec::new(), head: Vec::new(), code: 0 }
    }

    fn note(&mut self, note: Value) {
        self.notes += &format!("{note}\n");
    }

    fn mark(&mut self, t: f64) {
        self.main.extend(block(&[M::Mark((t * 1e6) as u64)]));
        self.head.extend(block(&[M::Mark((t * 1e6) as u64)]));
        self.note(json!(["until", t]));
    }

    /// Reads it, and returns the header and the arrays.
    fn look(self, gcode: &str) -> Result<(Value, impl Fn(&str) -> Vec<u8>), String> {
        let result = self.look_and_keep(gcode).map(|_| read(&self.folder.join("result.dwql")));
        fs::remove_dir_all(&self.folder).unwrap();
        result
    }

    fn look_and_keep(&self, gcode: &str) -> Result<writer::Done, String> {
        let f = |name: &str| self.folder.join(name);
        fs::write(f("job.gcode"), gcode).unwrap();
        fs::write(f("notes.jsonl"), &self.notes).unwrap();
        fs::write(f("out.serial"), &self.main).unwrap();
        fs::write(f("out.serial-EBBCan"), &self.head).unwrap();
        fs::write(f("batch.done"), format!("{}\n", self.code)).unwrap();
        fs::write(f("main.dict"), DICTIONARY).unwrap();
        let build = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/modded/build.toml");
        let args = Args {
            build: build.into(),
            to: f("result.dwql"),
            batch: self.folder.clone(),
            about: None,
            dicts: ["mcu", "EBBCan"].map(|n| (n.to_string(), f("main.dict"))).into(),
        };
        look(&args).map(|done| done.0)
    }
}

fn floats(bytes: Vec<u8>) -> Vec<f64> {
    bytes.as_chunks::<8>().0.iter().map(|b| f64::from_le_bytes(*b)).collect()
}

fn singles(bytes: &[u8]) -> Vec<f32> {
    bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect()
}

/// 20 mm along X at 62.5 mm/s, laying a line 0.2 mm high and 0.4 mm wide, from `t`.
fn lay_a_line(w: &mut Written, t: f64) {
    let start = (t * 1e6) as u32;
    // The A and B motors run backward with their pins high
    w.main.extend(block(&[
        M::Dir(0, false),
        M::Dir(1, false),
        M::Reset(0),
        M::Reset(1),
        M::Step(0, start, 1, 0),
        M::Step(1, start, 1, 0),
        M::Step(0, 200, 1599, 0),
        M::Step(1, 200, 1599, 0),
    ]));
    w.head.extend(block(&[
        M::Dir(3, true),
        M::Reset(3),
        M::Step(3, start, 1, 0),
        M::Step(3, 780, 409, 0),
    ]));
}

#[test]
fn a_line_is_laid_where_klipper_says() {
    let mut w = Written::new("line");
    w.note(json!(["heat", 1.0, "extruder", 245]));
    w.note(json!(["heat", 1.0, "heater_bed", 100]));
    w.note(json!(["skip", 1.0, 2.0, "homing", "Homing. Not tested."]));
    // Homing: the steps go nowhere, and then the nozzle is where Klipper says
    w.note(json!(["at", 1.0, -300, 100, 0]));
    w.note(json!(["drop", 1.1]));
    w.main.extend(block(&[M::Dir(0, true), M::Step(0, 1_200_000, 1, 0), M::Step(0, 100, 5000, 0)]));
    w.mark(1.5);
    w.note(json!(["at", 2.0, 100, 100, 0.2]));
    w.note(json!(["keep", 2.0]));
    w.note(json!(["layer", 3.0, 13]));
    w.note(json!(["file", 3.0, 30]));
    lay_a_line(&mut w, 3.0);
    w.note(json!(["file", 3.4, 58]));
    w.mark(3.5);
    w.note(json!(["end", 4.0]));
    let gcode = ";LAYER_CHANGE\nG1 X100 Y100 Z0.2\n;TYPE:Outer wall\nG1 X120 E0.665\n\
                 ; filament_type = PETG;PLA\n; filament_colour = #112233;#445566\n";
    let (header, array) = w.look(gcode).unwrap();

    assert_eq!(header["done"], true);
    assert_eq!(header["printer"], "SIM modded");
    assert_eq!(header["skipped"][0]["what"], "homing");
    assert_eq!(header["tools"]["1"], json!({"material": "PLA", "color": "#445566", "loaded": false}));
    assert_eq!(header["tools"]["0"]["material"], "PETG");
    assert_eq!((&header["problems"], &header["stopped"]), (&json!([]), &Value::Null));

    let beads = array("beads");
    let n = beads.len() / 32;
    assert_eq!(header["beads"]["count"], n);
    let ends = |i: usize| singles(&beads[i * 32..i * 32 + 24]);
    let (first, last) = (ends(0), ends(n - 1));
    assert!((first[0] - 100.0).abs() < 0.6 && (last[3] - 120.0).abs() < 0.1, "{first:?} {last:?}");
    let level = |i: usize| (ends(i)[1] - 100.0).abs() < 0.03 && (ends(i)[2] - 0.2).abs() < 0.001;
    assert!((0..n).all(level));
    assert!(beads.chunks(32).any(|b| b[31] == sim_machine::kind::OUTER_WALL));
    assert_eq!(beads[28..30], 2450u16.to_le_bytes());
    assert_eq!(header["layers"], json!([{"bead": 0, "t": 3.0, "file": 13, "z": 0.2}]));

    let (t, x) = (floats(array("t")), singles(&array("x")));
    assert!(t.is_sorted() && t.len() == x.len());
    assert!((t[t.len() - 1] - 5.0).abs() < 1e-9);
    assert_eq!(x[x.len() - 1], 120.0);
    // From where the machine starts to the line. Homing's steps would have taken it far to one side
    let start = MachineConfig::example().gantry.start_xy[0] as f32;
    assert!(x[0] == start && x.iter().all(|x| (99.9..=120.1).contains(x)), "{x:?}");
    let e = floats(array("extruder"));
    let fed = 410.0 * 46.9 / 9.0 / 3200.0;
    assert!((e[e.len() - 1] - fed).abs() < 1e-6);
}

/// Lines in the air hang lower than the file has them. They still belong to their own line, and so
/// does what comes after one whose end hangs.
#[test]
fn sagging_lines_and_the_ones_after_them_get_their_own_type() {
    let mut w = Written::new("bridge");
    w.note(json!(["heat", 0.0, "extruder", 255]));
    let mut gcode = "M83\n".to_string();
    let mut lines = vec![("Inner wall", 60.0, 0.2), ("Inner wall", 90.0, 0.2)];
    // Two walls, 10 mm apart
    lines.extend((2..=6).flat_map(|i| [60.0, 90.0].map(|x| ("Inner wall", x, 0.2 * i as f64))));
    // One across the gap, one over the right wall's end, and two layers somewhere else
    lines.extend([("Bridge", 75.0, 1.4), ("Overhang wall", 100.0, 1.4)]);
    lines.extend([("Outer wall", 160.0, 0.2), ("Top surface", 160.0, 0.4)]);
    for (i, (r#type, x, z)) in lines.into_iter().enumerate() {
        let t = 1.0 + i as f64;
        w.note(json!(["at", t, x, 100, z]));
        gcode += &format!(";TYPE:{type}\nG1 X{x} Y100 Z{z:.1}\nG1 X{} E0.665\n", x + 20.0);
        lay_a_line(&mut w, t + 0.1);
        w.note(json!(["file", t + 0.4, gcode.len()]));
        w.mark(t + 0.5);
    }
    w.note(json!(["end", 17.0]));
    let done = w.look_and_keep(&gcode).unwrap();
    let (_, array) = read(&w.folder.join("result.dwql"));
    fs::remove_dir_all(&w.folder).unwrap();

    let beads = array("beads");
    let beads: Vec<_> = beads.chunks(32).map(|b| (singles(&b[..24]), b[31])).collect();
    let between = |from: f32, to: f32| {
        let on_top = |b: &&(Vec<f32>, u8)| b.0[2].max(b.0[5]) > 1.0;
        let here = beads.iter().filter(|b| b.0[0] > from && b.0[3] < to);
        let found: Vec<_> = here.filter(on_top).collect();
        let lowest = found.iter().map(|b| b.0[5]).fold(f32::MAX, f32::min);
        (found.iter().map(|b| b.1).collect::<Vec<_>>(), lowest)
    };
    for (from, to, kind) in [(81.0, 89.0, kind::BRIDGE), (109.0, 121.0, kind::OVERHANG_WALL)] {
        let (kinds, lowest) = between(from, to);
        assert!(!kinds.is_empty() && kinds.iter().all(|k| *k == kind), "{beads:?}");
        assert!((0.5..1.2).contains(&lowest), "it doesn't hang: {beads:?}");
    }
    let after: Vec<_> = beads.iter().filter(|b| b.0[0] > 159.0).map(|b| (b.1, b.0[2])).collect();
    assert!(after.iter().any(|b| b.1 == 0.2) && after.iter().any(|b| b.1 == 0.4));
    let right = |(k, z): &(u8, f32)| *k == if *z < 0.3 { kind::OUTER_WALL } else { kind::TOP_SURFACE };
    assert!(after.iter().all(right), "{after:?}");
    assert_eq!((done.types.matched, done.types.by_place), (beads.len() as u64, 0), "{beads:?}");
}

/// The part up to there is what a real printer would make, so it's worth looking at.
#[test]
fn a_print_with_a_refused_command_stops_there() {
    let mut w = Written::new("refused");
    w.note(json!(["at", 2.0, 100, 100, 0.2]));
    w.note(json!(["heat", 1.0, "extruder", 245]));
    lay_a_line(&mut w, 3.0);
    w.note(json!(["file", 3.4, 6]));
    w.note(json!(["refused", 3.5, 6, "Move out of range"]));
    w.note(json!(["end", 3.5]));
    w.code = 255;
    let (header, array) = w.look("G1 X1\nG1 X999\n").unwrap();
    assert!(array("beads").len() >= 32);
    assert_eq!(header["done"], true);
    assert_eq!(header["stopped"]["file"], 6);
    assert_eq!(header["stopped"], header["problems"][0]);
    assert!(header["stopped"]["text"].as_str().unwrap().contains("Move out of range"));
    assert!((header["progress"]["share"].as_f64().unwrap() - 6.0 / 14.0).abs() < 1e-9);
}

#[test]
fn a_print_that_klipper_gave_up_leaves_nothing_but_the_reason() {
    for (code, reason) in [(0, "without finishing"), (255, "Klipper stopped with code 255")] {
        let mut w = Written::new(&format!("stopped-{code}"));
        w.mark(1.0);
        w.code = code;
        let folder = w.folder.clone();
        let error = w.look_and_keep("G28\n").err().unwrap();
        assert!(error.contains(reason), "{error}");
        let left = |name: &str| folder.join(name).exists();
        assert!(!left("result.dwql") && !left("result.part"));
        fs::remove_dir_all(&folder).unwrap();
    }
}

#[test]
fn a_stepper_that_the_build_file_lacks_is_an_error() {
    let mut w = Written::new("stepper");
    w.notes = w.notes.replace("PG4", "PA7");
    w.note(json!(["end", 1.0]));
    let error = w.look("G28\n").err().unwrap();
    assert!(error.contains("mcu:PA7"), "{error}");
}

#[test]
fn settings_that_make_no_sense_are_left_out() {
    let s = Spools::parse("; filament_type = Unobtainium;ABS\n;filament_colour = #12;#ABCDEF\n");
    let cfg = MachineConfig::example();
    assert_eq!(s.list(&cfg)["0"]["material"], cfg.filament.material);
    assert_eq!(s.list(&cfg)["1"], json!({"material": "ABS", "color": "#ABCDEF", "loaded": false}));
}
