//! Swapping parts, with the real catalog and a made-up printer's parts and trial builds.

mod common;

use common::*;
use serde_json::{json, Value};
use sim_machine::{EventKind, Machine, MachineConfig, Parts, Swapped, FAULTS};
use sim_types::World;
use std::path::{Path, PathBuf};

fn repo(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(path)
}

fn example() -> (Parts, Rig) {
    let config = MachineConfig::example();
    let parts = Parts::load(&repo("catalog"), &repo("tests/fixtures/modded"), &config).unwrap();
    let mut r = Rig::new(MachineConfig {
        filament: sim_machine::config::FilamentConfig { loaded: false, ..config.filament.clone() },
        ..config
    });
    r.wait(1.0);
    (parts, r)
}

/// The parts of the config that swaps look at, as Klipper reports them.
fn klipper() -> Value {
    json!({
        "extruder": {"rotation_distance": "46.9", "gear_ratio": "9:1", "control": "pid",
                     "pressure_advance": "0.035", "max_temp": "280", "dir_pin": "EBBCan:PD1"},
        "tmc2209 extruder": {"run_current": "0.600"},
        "probe": {"z_offset": "-1.500", "x_offset": "0", "y_offset": "0"},
        "input_shaper": {"shaper_freq_x": "50.0"},
        "stepper_y": {"position_max": "335"},
        "neopixel sb_leds": {"chain_count": "3"},
        "filament_switch_sensor pre_sensor": {}, "filament_switch_sensor post_sensor": {},
    })
}

fn swap(p: &mut Parts, r: &mut Rig, slot: &str, part: &str) -> Result<Swapped, String> {
    p.swap(&mut r.m, r.t, slot, part, Some(&klipper()))
}

fn refused(p: &mut Parts, r: &mut Rig, slot: &str, part: &str, why: &str) {
    let e = swap(p, r, slot, part).unwrap_err();
    println!("{slot} = {part}: {e}");
    assert!(e.contains(why), "{e}");
}

fn row<'a>(s: &'a Swapped, section: &str, option: &str) -> Option<&'a sim_machine::Setting> {
    s.config.iter().find(|c| c.section == section && c.option.as_deref() == Some(option))
}

/// How fast the toolhead rings after a jerk in X.
fn hz(r: &mut Rig) -> f64 {
    r.home(0, "x_endstop", 330.0);
    r.go([165.0, r.position()[1], 20.0], 100.0, 3000.0);
    r.go([165.5, r.position()[1], 20.0], 100.0, 20_000.0);
    let mut at = Vec::new();
    let mut last = 0.0;
    for i in 0..2000 {
        let a = r.m.accel(r.t + 2_000_000 + i * 100_000)[0];
        if last < 0.0 && a >= 0.0 {
            at.push(i as f64);
        }
        last = a;
    }
    r.wait(1.0);
    (at.len() - 1) as f64 / ((at[at.len() - 1] - at[0]) * 1e-4)
}

#[test]
fn an_a4t_toolhead_is_lighter_and_rings_faster() {
    let (mut p, mut r) = example();
    let real = hz(&mut r);
    let s = swap(&mut p, &mut r, "build", "a4t-g2").unwrap();
    println!("{}", serde_json::to_string_pretty(&s).unwrap());
    let a4t = hz(&mut r);
    println!("{real:.1} Hz, then {a4t:.1}");
    // The catalog's review: 464.5 g for the printer's own, 370.5 g for this one, boards not counted.
    let want = 50.0 * (0.65f64 / (0.65 - 0.094)).sqrt();
    assert!((real - 49.9).abs() < 0.5 && (a4t - want).abs() < 0.7, "{real} {a4t} {want}");
    assert!(s.changed[0].contains("94 g less"), "{:?}", s.changed);
    assert!(s.notes.iter().any(|n| n.contains("still runs the BTT EBB SB2209")));
    assert_eq!(p.changed()["extruder"].as_deref(), Some("wristwatch-g2"));
    assert_eq!(p.changed()["cover"], None);
    assert!(!p.changed().contains_key("frame"));

    // And back: exactly as it was.
    let s = swap(&mut p, &mut r, "build", "real").unwrap();
    assert!(s.changed[0].contains("94 g more"));
    assert_eq!((s.config, s.notes), (vec![], vec![]));
    assert!(p.changed().is_empty());
    assert!((hz(&mut r) - real).abs() < 0.2);
}

/// `tools/catalog` reviews the same builds in full. Both must name the same settings, except the
/// board's pins, which the simulation leaves alone.
#[test]
fn the_settings_are_the_ones_the_catalogs_review_finds() {
    for build in ["a4t-g2", "a4t-crossbow", "a4t-stock-idlers"] {
        let (mut p, mut r) = example();
        let s = swap(&mut p, &mut r, "build", build).unwrap();
        let file = repo(&format!("tools/catalog/samples/modded-{build}.json"));
        let review: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let mut want: Vec<_> = review["config"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| (text(&c["section"]), text(&c["option"]), text(&c["action"])))
            .filter(|(section, option, _)| {
                !section.starts_with("mcu ")
                    && !["pin", "tachometer_pin", "axes_map"].contains(&option.as_str())
                    && !["controller_fan controller_fan2", "temperature_sensor toolhead"]
                        .contains(&section.as_str())
                    // It uses a sensor that's gone. The simulation doesn't read macros.
                    && section != "gcode_macro LOAD_FILAMENT"
            })
            .collect();
        let row = |c: &sim_machine::Setting| {
            (c.section.clone(), c.option.clone().unwrap_or_default(), c.action.clone())
        };
        let mut got: Vec<_> = s.config.iter().map(row).collect();
        want.sort();
        got.sort();
        assert_eq!(got, want, "{build}");
    }
}

#[test]
fn an_orbiter_feeds_too_little_until_klipper_knows() {
    let (mut p, mut r) = example();
    swap(&mut p, &mut r, "build", "a4t-g2").unwrap();
    let s = swap(&mut p, &mut r, "extruder", "orbiter-2").unwrap();
    println!("{:?}", s.changed);
    // Its own printed board mount came with it.
    assert_eq!(p.changed()["board-mount"].as_deref(), Some("a4t-board-mount-orbiter2"));
    assert!(s.changed[0].contains("A4T board mount for Orbiter 2"));
    let turn = row(&s, "extruder", "rotation_distance").unwrap();
    assert_eq!((turn.action.as_str(), turn.needs.as_deref()), ("set", Some("4.69")));
    assert_eq!(turn.now.as_deref(), Some("46.9"));
    let gears = row(&s, "extruder", "gear_ratio").unwrap();
    assert_eq!((gears.action.as_str(), &gears.needs), ("remove", &None));
    assert_eq!(row(&s, "tmc2209 extruder", "run_current").unwrap().needs.as_deref(), Some("0.85"));

    let m = &r.m.config().motors[E];
    assert_eq!((m.rotation_distance, m.gear_ratio), (4.69, 1.0));
    assert!(s.changed[2].contains("feeds 4.69 mm of filament, not 5.21"), "{:?}", s.changed);
    assert_eq!(s.changed[3], "With its settings as they are, Klipper gives 90% of the plastic it means to.");

    // Once Klipper has the new numbers, they aren't on the list.
    r.wait(1.0);
    let mut k = klipper();
    k["extruder"]["rotation_distance"] = json!("4.69");
    k["extruder"].as_object_mut().unwrap().remove("gear_ratio");
    p.swap(&mut r.m, r.t, "idler-left", "ramalama-24-front-idler-left", Some(&k)).unwrap();
    let s = p.swap(&mut r.m, r.t, "idler-left", "bfi-24-front-idler-left", Some(&k)).unwrap();
    assert_eq!(row(&s, "extruder", "rotation_distance"), None);
    assert_eq!(row(&s, "extruder", "gear_ratio"), None);
    assert!(!s.changed.iter().any(|c| c.contains("plastic")));

    // Back to the real toolhead with Klipper still set for the Orbiter: it says what to put back.
    let s = p.swap(&mut r.m, r.t, "build", "real", Some(&k)).unwrap();
    assert!(s.changed.last().unwrap().contains("Klipper gives 111% of the plastic"), "{:?}", s.changed);
    assert_eq!(row(&s, "extruder", "rotation_distance").unwrap().needs.as_deref(), Some("46.9"));
    assert_eq!(row(&s, "extruder", "gear_ratio").unwrap().needs.as_deref(), Some("9:1"));
}

/// The standard printer's own list, trial build and machine, without a Klipper to ask.
#[test]
fn the_standard_printer_takes_an_a4t_too() {
    let text = std::fs::read_to_string(repo("printers/voron-24/build.toml")).unwrap();
    let mut config = MachineConfig::from_build_file(&text).unwrap();
    config.filament.loaded = false;
    let mut p = Parts::load(&repo("catalog"), &repo("printers/voron-24"), &config).unwrap();
    let mut m = sim_machine::Machine::new(config).unwrap();
    let t = 1_000_000_000;
    let s = p.swap(&mut m, t, "build", "a4t-g2", None).unwrap();
    println!("{:#?} {:#?}", s.changed, s.notes);
    // The catalog has no weight for the toolhead's board, and says so.
    assert!(s.notes[0].contains("EBB SB2209") && !s.config.is_empty(), "{:?}", s.notes);
    assert!(!p.changed().is_empty());
    p.swap(&mut m, t, "build", "real", None).unwrap();
    assert!(p.changed().is_empty());
}

/// A copy of the catalog and of the printer's parts, to change.
fn copy(name: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("gg-parts-{name}-{}", std::process::id()));
    let real = [("catalog/parts", "catalog/parts"), ("tests/fixtures/modded", "printer"),
                ("tests/fixtures/modded/what-if", "printer/what-if")];
    for (from, to) in real {
        std::fs::create_dir_all(folder.join(to)).unwrap();
        for f in std::fs::read_dir(repo(from)).unwrap().map(Result::unwrap) {
            if f.path().extension().is_some_and(|e| e == "toml") {
                std::fs::copy(f.path(), folder.join(to).join(f.file_name())).unwrap();
            }
        }
    }
    folder
}

/// The catalog marks what it isn't sure of. A swap passes that on, and never fills in a gap.
#[test]
fn guesses_and_gaps_are_named() {
    let folder = copy("guesses");
    let build = std::fs::read_to_string(folder.join("printer/what-if/a4t-g2.toml")).unwrap();
    let sherpa = build
        .replace("a4t-cowling-bambu-o2-tap", "a4t-cowling-bambu-sherpa-tap")
        .replace("[[part]]\nid = \"adapter\"\npart = \"a4t-adapter-wwg2-tap\"\non = \"body\"\n", "")
        .replace("part = \"wristwatch-g2\"\non = \"adapter\"", "part = \"sherpa-mini\"\non = \"body\"")
        .replace("a4t-board-mount-wwg2", "a4t-board-mount-sherpa-mini");
    std::fs::write(folder.join("printer/what-if/a4t-sherpa.toml"), sherpa).unwrap();
    let (_, mut r) = example();
    let load = |r: &Rig| Parts::load(&folder.join("catalog"), &folder.join("printer"), r.m.config()).unwrap();
    let said = |s: &Swapped, words: &str| s.notes.iter().any(|n| n.contains(words));

    let mut p = load(&r);
    let s = swap(&mut p, &mut r, "build", "a4t-sherpa").unwrap();
    println!("{:#?}", s.notes);
    // Nobody knows the airflow of the 5015 it had, so the 4010s' guess isn't used or mentioned.
    assert!(said(&s, "The print cools as before: the catalog has no airflow for 50 x 15 mm blower"));
    assert!(!said(&s, "airflow is a guess"));
    assert!(said(&s, "Sherpa Mini extruder's rotation_distance is a guess. This is Voron's starting value"));
    assert!(!said(&s, "gear_ratio is a guess"));
    assert!(s.notes.iter().any(|n| {
        n.starts_with("These weights are guesses: ") && n.contains("; Filament sensor before the extruder;")
    }));
    let turn = row(&s, "extruder", "rotation_distance").unwrap();
    assert_eq!((turn.known.as_deref(), turn.needs.as_deref()), (Some("guess"), Some("22.6789511")));
    assert_eq!(row(&s, "extruder", "gear_ratio").unwrap().known.as_deref(), Some("derived"));

    // With the 5015's airflow, the 4010s' is used, and it's a guess.
    swap(&mut p, &mut r, "build", "real").unwrap();
    let blower = folder.join("catalog/parts/fan-5015-blower-24v.toml");
    let text = std::fs::read_to_string(&blower).unwrap();
    let known = "\n[[physics]]\nwhat = \"airflow_cfm\"\nvalue = 4.0\nknown = \"published\"\n";
    std::fs::write(&blower, text + known).unwrap();
    let s = swap(&mut load(&r), &mut r, "build", "a4t-g2").unwrap();
    println!("{:#?} {:#?}", s.changed, s.notes);
    assert!(!said(&s, "The print cools as before"));
    assert_eq!(s.notes.iter().filter(|n| n.contains("airflow is a guess")).count(), 1);
    std::fs::remove_dir_all(&folder).unwrap();
}

#[test]
fn without_tap_nothing_stops_the_nozzle_at_the_bed() {
    let (mut p, mut r) = example();
    let trips = r.probe();
    r.wait(1.0);
    let s = swap(&mut p, &mut r, "carriage", "voron-cw2-carriage").unwrap();
    println!("{:?} {:?}", s.changed, s.notes);
    assert!(s.changed.iter().any(|c| c == "Tap is gone."));
    assert!(s.notes.iter().any(|n| n.contains("no probe")));
    assert_eq!((s.config[0].section.as_str(), s.config[0].action.as_str()), ("probe", "remove"));
    let tap = r.m.switch_id("tap").unwrap();
    let [x, y, up] = r.position();
    // One millimeter past where the nozzle meets the bed: not enough to trip Tap, if it were there.
    r.go([x, y, trips + 0.74], 5.0, 350.0);
    assert!(!r.m.switch(r.t, tap));
    assert!(r.m.take_events().iter().any(|e| e.kind == EventKind::HitBed));
    r.go([x, y, trips - 0.1], 5.0, 350.0);
    assert!(!r.m.switch(r.t, tap));
    r.go([x, y, up], 5.0, 350.0);
    r.wait(1.0);
    swap(&mut p, &mut r, "carriage", "voron-tap-r8").unwrap();
    r.m.take_events();
    assert!((r.probe() - trips).abs() < 0.002);
    assert!(r.m.take_events().is_empty());
}

#[test]
fn only_a_tap_can_jam() {
    let (mut p, mut r) = example();
    let offered = |r: &Rig| r.m.faults().iter().any(|f| f.name == "tap_stuck");
    assert!(offered(&r));
    r.m.set_fault(r.t, "tap_stuck", true).unwrap();
    swap(&mut p, &mut r, "carriage", "voron-cw2-carriage").unwrap();
    assert!(!offered(&r));
    assert!(r.m.set_fault(r.t, "tap_stuck", true).unwrap_err().contains("Unknown fault"));
    // A new Tap isn't jammed.
    swap(&mut p, &mut r, "carriage", "voron-tap-r8").unwrap();
    assert!(offered(&r) && r.m.faults().iter().all(|f| !f.on));

    // The ten-color printer probes with a switch at the nozzle's tip.
    let text = std::fs::read_to_string(repo("printers/ten-color/machine.toml")).unwrap();
    let file: toml::Value = toml::from_str(&text).unwrap();
    let tap = file["machine"]["tap"].clone().try_into().unwrap();
    let m = Machine::new(MachineConfig { tap, ..MachineConfig::example() }).unwrap();
    assert!(m.faults().iter().all(|f| f.name != "tap_stuck") && m.faults().len() == FAULTS.len() - 1);
}

#[test]
fn what_doesnt_fit_is_refused_with_a_reason() {
    let (mut p, mut r) = example();
    let (p, r) = (&mut p, &mut r);
    refused(p, r, "wing", "orbiter-2", "no place called \"wing\"");
    refused(p, r, "extruder", "warp-drive", "no part \"warp-drive\"");
    refused(p, r, "extruder", "galileo2-g2e", "already");
    refused(p, r, "extruder", "octopus-v1", "an extruder");
    refused(p, r, "build", "a4t-v9", "a4t-crossbow, a4t-g2");
    refused(p, r, "build", "real", "already");
    refused(p, r, "extruder", "orbiter-2", "doesn't fit on the Stealthburner printhead");
    // It fits, but has no place for the two filament sensors.
    refused(p, r, "extruder", "clockwork2", "Filament sensor");
    refused(p, r, "carriage", "xol-carriage-v2", "Voron Clockwork 2 carriage");
    refused(p, r, "build", "a4tv2-crossbow", "doesn't fit");
    // On the A4T, whose board has only 24 V.
    swap(p, r, "build", "a4t-g2").unwrap();
    refused(p, r, "hotend-fan", "fan-2510-delta-5v", "needs 5 V");
    assert!(p.changed().contains_key("body"), "a refusal changes nothing");
}

#[test]
fn a_swap_waits_until_the_printer_is_still_cold_and_empty() {
    let (mut p, _) = example();
    let mut r = Rig::example(|_| ());
    r.wait(1.0);
    let (p, r) = (&mut p, &mut r);
    refused(p, r, "build", "a4t-g2", "Unload it first");
    r.m.unload_filament(r.t, 0).unwrap_err(); // the gears hold it
    // The idlers don't touch the filament.
    swap(p, r, "idler-left", "bfi-24-front-idler-left").unwrap();

    r.m.heater(r.t, 0, 1.0);
    r.wait(10.0);
    refused(p, r, "idler-left", "voron-24-front-idler-left", "hotend heater is on");
    r.m.heater(r.t, 0, 0.0);
    r.wait(1.0);
    refused(p, r, "idler-left", "voron-24-front-idler-left", "°C");
    r.wait(900.0);
    r.step(X, true);
    refused(p, r, "idler-left", "voron-24-front-idler-left", "moving");
    r.wait(1.0);
    swap(p, r, "idler-left", "voron-24-front-idler-left").unwrap();
    assert!(p.changed().is_empty());
}

/// Few parts in the catalog have heater, nozzle or airflow numbers, so these are made up.
#[test]
fn a_hotend_and_fans_with_numbers_change_the_heat() {
    let folder = copy("numbers");
    let parts = folder.join("catalog/parts");
    let part = |id: &str, kind: &str, mount: &str, more: &str| {
        let text = format!(
            "id = \"{id}\"\nname = \"Made-up {id}\"\nkind = \"{kind}\"\nmass = {{ g = 30 }}\n{more}\n\
             [[mounts_to]]\nmount = \"{mount}\"\n"
        );
        std::fs::write(parts.join(format!("{id}.toml")), text).unwrap();
    };
    let number = |what: &str, value: f64| format!("[[physics]]\nwhat = \"{what}\"\nvalue = {value}\n");
    let big = [number("heater_w", 70.0), number("block_j_k", 12.0), number("nozzle_mm", 0.6)].concat();
    part("big-hotend", "hotend", "sb-hotend", &big);
    part("bare-hotend", "hotend", "sb-hotend", "");
    part("strong-fan", "fan", "fan-5015-blower", &format!("role = \"fan\"\nvolts = \"VIN\"\n{}", number("airflow_cfm", 8.0)));
    let old = parts.join("fan-5015-blower-24v.toml");
    let text = std::fs::read_to_string(&old).unwrap() + &number("airflow_cfm", 4.0);
    std::fs::write(&old, text).unwrap();

    let (_, mut r) = example();
    let config = r.m.config().clone();
    let mut p = Parts::load(&folder.join("catalog"), &repo("tests/fixtures/modded"), &config).unwrap();
    let s = swap(&mut p, &mut r, "hotend", "bare-hotend").unwrap();
    println!("{:?} {:?}", s.changed, s.notes);
    assert!(s.notes.iter().any(|n| n.contains("heater power, heat capacity and nozzle size")));
    assert_eq!(r.m.config().heaters[0].power_w, config.heaters[0].power_w);

    let s = swap(&mut p, &mut r, "hotend", "big-hotend").unwrap();
    println!("{:?} {:?}", s.changed, s.notes);
    let c = r.m.config().clone();
    let at_245 = c.heaters[0].power_w / (1.0 + c.heat.core_ptc_per_k * 220.0);
    assert!((at_245 - 70.0).abs() < 1e-9);
    assert_eq!(c.heat.nozzle_j_k, 12.0);
    assert!((c.filament.lag_s / config.filament.lag_s - (4.0f64 / 6.0).powi(3)).abs() < 1e-9);
    // Twice the heat capacity: at full power for 10 s it gets less hot than the one it had.
    let warm = |r: &mut Rig| {
        r.m.heater(r.t, 0, 1.0);
        r.wait(10.0);
        r.m.heater(r.t, 0, 0.0);
        let c = r.m.snapshot(r.t).temps[0];
        r.wait(1500.0);
        c
    };
    let big = warm(&mut r);
    swap(&mut p, &mut r, "hotend", "bambu-style-hotend").unwrap();
    let real = warm(&mut r);
    println!("after 10 s at full power: {big:.0} C, the one it had {real:.0} C");
    assert!(big < real - 10.0);

    let s = swap(&mut p, &mut r, "part-fan", "strong-fan").unwrap();
    println!("{:?} {:?}", s.changed, s.notes);
    let ratio = r.m.config().heat.nozzle_fan_loss_w_k / config.heat.nozzle_fan_loss_w_k;
    assert!((ratio - 2f64.powf(0.8)).abs() < 1e-9);
    std::fs::remove_dir_all(&folder).unwrap();
}
