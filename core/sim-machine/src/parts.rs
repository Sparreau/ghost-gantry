//! Swapping parts. Reads the catalog and the printer's list of parts, says what fits, and turns a
//! set of parts into the machine's own numbers. `tools/catalog/rules.py` holds the full review of a
//! build; this has only what a running simulation needs.

use crate::config::{Drives, HeatConfig, Heats, MachineConfig, Place};
use crate::hands::{Fault, TOUCH_C};
use crate::Machine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sim_types::Ns;
use std::collections::BTreeMap;
use std::path::Path;

/// The slot that stands for a whole build: `part` is then a file in `what-if/`, or `REAL`.
pub const BUILD: &str = "build";
pub const REAL: &str = "real";
/// Parts with this tag probe with the nozzle itself.
const NOZZLE_PROBE: &str = "nozzle-probe";

/// Cooling grows more slowly than the air that does it: the usual power for forced air.
const COOLING_POWER: f64 = 0.8;
/// Pressure needed to push plastic through a nozzle falls with about this power of its size.
const NOZZLE_POWER: i32 = 3;
const USUAL_NOZZLE_MM: f64 = 0.4;
/// Printing temperature at which the catalog gives a heater's watts.
const HEATER_RATED_C: f64 = 245.0;

// ---------------------------------------------------------------------------------------- files

/// One file in `catalog/parts`. Fields this doesn't use are left out.
#[derive(Clone, Debug, Deserialize)]
struct Part {
    id: String,
    name: String,
    kind: String,
    #[serde(default)]
    tags: Vec<String>,
    mass: Mass,
    /// Fans only: "fan" cools the print, "hotend_fan" the heat break.
    role: Option<String>,
    volts: Option<String>,
    board: Option<Board>,
    #[serde(default)]
    mounts_to: Vec<Mount>,
    #[serde(default)]
    offers: Vec<Mount>,
    #[serde(default)]
    config: Vec<Entry>,
    #[serde(default)]
    conflicts: Vec<Conflict>,
    #[serde(default)]
    physics: Vec<Physics>,
}

#[derive(Clone, Debug, Deserialize)]
struct Mass {
    g: Option<f64>,
    #[serde(default)]
    known: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Board {
    #[serde(default)]
    fan_volts: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct Mount {
    mount: String,
    #[serde(default = "one")]
    max: usize,
    /// Offers with the same `shares` are one place.
    shares: Option<String>,
}

fn one() -> usize {
    1
}

impl Mount {
    fn place(&self) -> &str {
        self.shares.as_deref().unwrap_or(&self.mount)
    }
}

/// A line of `printer.cfg` that a part asks for.
#[derive(Clone, Debug, Deserialize)]
struct Entry {
    section: String,
    option: Option<String>,
    value: Option<toml::Value>,
    action: String,
    #[serde(default)]
    why: String,
    /// `published`, `measured`, `derived` or `guess`, as everywhere in the catalog.
    #[serde(default)]
    known: String,
    /// For a guess: what a person has to do to be sure.
    check: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct Conflict {
    level: String,
    with: Vec<String>,
    why: String,
}

/// A number the simulation can use: `heater_w` at `HEATER_RATED_C`, `block_j_k` for the block and
/// nozzle without the heater, `nozzle_mm` or `airflow_cfm`.
#[derive(Clone, Debug, Deserialize)]
struct Physics {
    what: String,
    value: f64,
    #[serde(default)]
    known: String,
    check: Option<String>,
}

const GUESS: &str = "guess";

impl Part {
    fn entry(&self, section: &str, option: &str) -> Option<&Entry> {
        self.config.iter().find(|e| e.section == section && e.option.as_deref() == Some(option))
    }

    fn text(&self, section: &str, option: &str) -> Option<String> {
        self.entry(section, option)?.value.as_ref().map(shown)
    }

    fn physics(&self, what: &str) -> Option<f64> {
        self.physics.iter().find(|p| p.what == what).map(|p| p.value)
    }

    /// Says so if a number the simulation now uses is only a guess.
    fn own_up(&self, what: &str, known: &str, check: &Option<String>, notes: &mut Vec<String>) {
        if known == GUESS {
            let check = check.as_ref().map_or(String::new(), |c| format!(" {c}"));
            notes.push(format!("The {}'s {what} is a guess.{check}", self.name));
        }
    }

    fn own_up_physics(&self, what: &str, called: &str, notes: &mut Vec<String>) {
        if let Some(p) = self.physics.iter().find(|p| p.what == what) {
            self.own_up(called, &p.known, &p.check, notes);
        }
    }

    /// Whether it plugs into something `host` has, however many are there already.
    fn joins(&self, host: &Part) -> bool {
        self.mounts_to.iter().any(|m| host.offers.iter().any(|o| o.mount == m.mount))
    }

    fn is(&self, tag: &str) -> bool {
        self.id == tag || self.tags.iter().any(|t| t == tag)
    }
}

fn shown(v: &toml::Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), str::to_string)
}

/// One `[[part]]` of a build: what's in a slot, and the slot it plugs into.
#[derive(Clone, Debug, Deserialize)]
struct Piece {
    id: String,
    part: String,
    on: Option<String>,
    /// Sections of `printer.cfg` that drive it.
    #[serde(default)]
    config: Vec<String>,
}

impl Piece {
    fn same(&self, other: &Piece) -> bool {
        (&self.id, &self.part, &self.on) == (&other.id, &other.part, &other.on)
    }
}

#[derive(Deserialize)]
struct BuildFile {
    #[serde(default)]
    name: String,
    #[serde(default)]
    remove: Vec<String>,
    #[serde(default)]
    part: Vec<Piece>,
}

// -------------------------------------------------------------------------------------- a build

/// The machine's numbers that depend on its parts.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Fit {
    pub extra_mass_kg: f64,
    pub gantry_kg: f64,
    /// Filament for a turn of the extruder's motor, as Klipper has it.
    pub rotation_distance: f64,
    pub gear_ratio: f64,
    /// Zero without a Tap: the nozzle can't give, and nothing trips.
    pub tap_lift_mm: f64,
    pub tap_carriage: bool,
    pub heater_w: f64,
    pub block_j_k: f64,
    pub nozzle_mm: f64,
    pub lag_s: f64,
    pub part_fan_w_k: f64,
    pub hotend_fan_w_k: f64,
}

impl Fit {
    fn of(c: &MachineConfig) -> Self {
        let extruder = c.motors.iter().find(|m| m.drives == Drives::Extruder);
        let heater = c.heaters.iter().find(|h| h.heats == Heats::Nozzle);
        Self {
            extra_mass_kg: c.resonance.extra_mass_kg,
            gantry_kg: c.gantry.mass_kg,
            rotation_distance: extruder.map_or(1.0, |m| m.rotation_distance),
            gear_ratio: extruder.map_or(1.0, |m| m.gear_ratio),
            tap_lift_mm: c.tap.max_lift_mm,
            tap_carriage: c.tap.carriage,
            heater_w: heater.map_or(0.0, |h| h.power_w),
            block_j_k: c.heat.nozzle_j_k,
            nozzle_mm: USUAL_NOZZLE_MM,
            lag_s: c.filament.lag_s,
            part_fan_w_k: c.heat.nozzle_fan_loss_w_k,
            hotend_fan_w_k: c.heat.toolhead_fan_loss_w_k,
        }
    }

    fn mm_per_turn(&self) -> f64 {
        self.rotation_distance / self.gear_ratio
    }
}

/// What a swap did, for the page to show.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Swapped {
    /// What's different in the simulation now.
    pub changed: Vec<String>,
    /// What the simulation can't show, and what the catalog doesn't know.
    pub notes: Vec<String>,
    /// Settings Klipper needs changed for these parts, as the real printer would.
    pub config: Vec<Setting>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Setting {
    pub section: String,
    /// None: the whole section.
    pub option: Option<String>,
    /// `set`, `add`, `remove`, `recalibrate` or `check`, as in the catalog.
    pub action: String,
    /// What Klipper has. None if it isn't set, or Klipper can't be asked.
    pub now: Option<String>,
    pub needs: Option<String>,
    pub why: String,
    /// How the catalog knows: `published`, `measured`, `derived` or `guess`. None for a section
    /// that goes because its part has gone.
    pub known: Option<String>,
}

/// The catalog, this printer's real parts, its trial builds, and what's on it now.
pub struct Parts {
    catalog: BTreeMap<String, Part>,
    real: Vec<Piece>,
    trials: BTreeMap<String, Vec<Piece>>,
    now: Vec<Piece>,
    /// The machine as its build file has it: with the real parts.
    real_fit: Fit,
    /// Only what's needed to say how fast it rings.
    ringing: ([f64; 2], [f64; 2]),
}

fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    toml::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn toml_files(folder: &Path) -> Vec<std::path::PathBuf> {
    let entries = std::fs::read_dir(folder).into_iter().flatten().flatten().map(|e| e.path());
    let mut files: Vec<_> = entries.filter(|p| p.extension().is_some_and(|e| e == "toml")).collect();
    files.sort();
    files
}

/// "a, b and 2 c", or "a; b, 24 V; 2 c" when the names have commas of their own.
fn list(names: &[&str]) -> String {
    let mut counted: Vec<(&str, usize)> = Vec::new();
    for name in names {
        match counted.iter_mut().find(|c| c.0 == *name) {
            Some(c) => c.1 += 1,
            None => counted.push((name, 1)),
        }
    }
    let text = |(name, n): &(&str, usize)| if *n > 1 { format!("{n} {name}") } else { name.to_string() };
    let names: Vec<String> = counted.iter().map(text).collect();
    joined(&names.iter().map(String::as_str).collect::<Vec<_>>())
}

fn joined(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => one.to_string(),
        _ if names.iter().any(|n| n.contains(',')) => names.join("; "),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

impl Parts {
    /// `catalog` is the repo's `catalog/`; `printer` the folder with `parts.toml` and `what-if/`.
    pub fn load(catalog: &Path, printer: &Path, machine: &MachineConfig) -> Result<Self, String> {
        let real: BuildFile = read(&printer.join("parts.toml"))?;
        let mut parts = BTreeMap::new();
        for file in toml_files(&catalog.join("parts")) {
            let part: Part = read(&file)?;
            parts.insert(part.id.clone(), part);
        }
        let mut trials = BTreeMap::new();
        for file in toml_files(&printer.join("what-if")) {
            let trial: BuildFile = read(&file)?;
            let kept = real.part.iter().filter(|p| !trial.remove.contains(&p.id)).cloned();
            let name = file.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            let mut pieces: Vec<Piece> = kept.collect();
            let kept = pieces.len();
            pieces.extend(trial.part);
            // A new part is driven by the same sections as the one whose job it takes.
            for i in kept..pieces.len() {
                if pieces[i].config.is_empty() {
                    pieces[i].config = inherited(&pieces[i], &pieces[..kept], &real.part, &parts);
                }
            }
            trials.insert(name, pieces);
        }
        let me = Self {
            now: real.part.clone(),
            real: real.part,
            trials,
            catalog: parts,
            real_fit: Fit::of(machine),
            ringing: (machine.resonance.hz, machine.resonance.mass_kg),
        };
        for p in me.real.iter().chain(me.trials.values().flatten()) {
            if !me.catalog.contains_key(&p.part) {
                return Err(format!("{}: no part \"{}\" in the catalog", real.name, p.part));
            }
        }
        me.check(&me.real).map_err(|e| format!("{}: {e}", real.name))?;
        Ok(me)
    }

    /// Slots that differ from the real printer, with the part there now. None: nothing.
    pub fn changed(&self) -> BTreeMap<String, Option<String>> {
        let find = |list: &[Piece], id: &str| list.iter().find(|p| p.id == id).map(|p| p.part.clone());
        let ids = self.now.iter().chain(&self.real).map(|p| p.id.clone());
        ids.map(|id| (id.clone(), find(&self.now, &id)))
            .filter(|(id, part)| *part != find(&self.real, id))
            .collect()
    }

    /// Puts `part` in `slot`, on the machine too. `klipper` is its config as sections of options.
    pub fn swap(
        &mut self,
        machine: &mut Machine,
        t: Ns,
        slot: &str,
        part: &str,
        klipper: Option<&Value>,
    ) -> Result<Swapped, String> {
        let (new, also) = self.plan(slot, part)?;
        let (fit, notes) = self.fit(&new)?;
        let (before, _) = self.fit(&self.now)?;
        let moved: Vec<&Part> = new
            .iter()
            .filter(|p| !self.now.iter().any(|q| q.same(p)))
            .map(|p| &self.catalog[&p.part])
            .collect();
        let on_path = ["extruder", "hotend", "toolhead-body", "carriage", "cutter"];
        let opens = moved.iter().any(|p| on_path.contains(&p.kind.as_str()));
        machine.refit(t, &fit, opens)?;

        let mut changed: Vec<String> = also.into_iter().chain(self.changes(&before, &fit)).collect();
        if let Some(thinks) = klipper.and_then(klippers_mm_per_turn) {
            let given = fit.mm_per_turn() / thinks;
            if (given - 1.0).abs() > 0.005 {
                changed.push(format!(
                    "With its settings as they are, Klipper gives {:.0}% of the plastic it means to.",
                    100.0 * given
                ));
            }
        }
        let config = self.config(&new, &fit, klipper);
        self.now = new;
        Ok(Swapped { changed, notes, config })
    }

    fn part(&self, p: &Piece) -> &Part {
        &self.catalog[&p.part] // `load` and `plan` let no other in
    }

    /// The parts after a swap, and what else had to change for it to fit.
    fn plan(&self, slot: &str, part: &str) -> Result<(Vec<Piece>, Vec<String>), String> {
        let same = || Err("That's what's on the printer already.".to_string());
        if slot == BUILD {
            let new = if part == REAL {
                &self.real
            } else {
                self.trials.get(part).ok_or_else(|| {
                    let known: Vec<&str> = self.trials.keys().map(String::as_str).collect();
                    format!("There's no trial build \"{part}\". There are: {REAL}, {}.", known.join(", "))
                })?
            };
            if new.len() == self.now.len() && new.iter().zip(&self.now).all(|(a, b)| a.same(b)) {
                return same();
            }
            self.check(new)?;
            return Ok((new.clone(), Vec::new()));
        }
        let Some(at) = self.now.iter().position(|p| p.id == slot) else {
            let slots: Vec<&str> = self.now.iter().map(|p| p.id.as_str()).collect();
            return Err(format!("There's no place called \"{slot}\". There are: {}.", slots.join(", ")));
        };
        let Some(new) = self.catalog.get(part) else {
            return Err(format!("The catalog has no part \"{part}\"."));
        };
        let old = self.part(&self.now[at]);
        if old.id == new.id {
            return same();
        }
        if old.kind != new.kind {
            let a = |kind: &str| {
                let an = if kind.starts_with(['a', 'e', 'i', 'o', 'u']) { "an" } else { "a" };
                format!("{an} {}", kind.replace('-', " "))
            };
            return Err(format!(
                "The {} is {}. It can't take the place of the {}, {}.",
                new.name, a(&new.kind), old.name, a(&old.kind)
            ));
        }
        let (build, also) = self.put(at, new);
        let Err(why) = self.check(&build) else {
            return Ok((build, also));
        };
        let fits: Vec<&str> = self
            .catalog
            .values()
            .filter(|p| p.kind == old.kind && p.id != old.id)
            .filter(|p| self.check(&self.put(at, p).0).is_ok())
            .map(|p| p.name.as_str())
            .collect();
        let others = if fits.is_empty() {
            "Nothing else in the catalog fits there by itself: try a whole trial build.".into()
        } else {
            format!("These fit there: {}.", list(&fits))
        };
        Err(format!("{why} {others}"))
    }

    /// Puts a part in place of another. A printed bracket that only fits the old one gives way to
    /// the one made for the new part.
    fn put(&self, at: usize, new: &Part) -> (Vec<Piece>, Vec<String>) {
        let mut build = self.now.clone();
        build[at].part = new.id.clone();
        if let Some(real) = self.real.iter().find(|p| p.same(&build[at])) {
            build[at].config = real.config.clone();
        } else if new.kind == "carriage" && !new.is(NOZZLE_PROBE) {
            build[at].config.retain(|s| s != "probe");
        }
        let mut also = Vec::new();
        let slot = build[at].id.clone();
        for i in 0..build.len() {
            let old = self.part(&build[i]);
            let bracket = ["board-mount", "extruder-adapter", "duct"].contains(&old.kind.as_str());
            if build[i].on.as_deref() != Some(slot.as_str()) || !bracket || old.joins(new) {
                continue;
            }
            let holds: Vec<&Part> = build
                .iter()
                .filter(|p| p.on.as_ref() == Some(&build[i].id))
                .map(|p| self.part(p))
                .collect();
            let made_for = self.catalog.values().find(|p| {
                p.kind == old.kind && p.joins(new) && holds.iter().all(|held| held.joins(p))
            });
            if let Some(p) = made_for {
                also.push(format!("The {} needs the {}, so that's changed too.", new.name, p.name));
                build[i].part = p.id.clone();
            }
        }
        (build, also)
    }

    /// Whether every part has a place, nothing blocks another, and no fan gets the wrong voltage.
    fn check(&self, build: &[Piece]) -> Result<(), String> {
        let mut taken: BTreeMap<(&str, &str), usize> = BTreeMap::new();
        for p in build {
            let part = self.part(p);
            let Some(on) = &p.on else { continue };
            let Some(host) = build.iter().find(|q| q.id == *on) else {
                return Err(format!("There's nothing left to hold the {}.", part.name));
            };
            let host_part = self.part(host);
            let offers = || {
                host_part.offers.iter().filter(|o| part.mounts_to.iter().any(|m| m.mount == o.mount))
            };
            if offers().next().is_none() {
                return Err(format!("The {} doesn't fit on the {}.", part.name, host_part.name));
            }
            let used = |o: &Mount| taken.get(&(on.as_str(), o.place())).copied().unwrap_or(0);
            let Some(free) = offers().find(|o| used(o) < o.max) else {
                return Err(format!("There's no room left on the {} for the {}.", host_part.name, part.name));
            };
            *taken.entry((on.as_str(), free.place())).or_default() += 1;
        }
        if let Some((part, conflict, hit)) = self.conflicts(build, "blocks").next() {
            return Err(format!("The {} doesn't work with the {}: {}", part.name, hit.name, conflict.why));
        }
        let boards = || build.iter().map(|p| self.part(p)).filter(|p| p.kind == "board");
        for fan in build.iter().map(|p| self.part(p)) {
            let Some(volts) = &fan.volts else { continue };
            // The toolhead's board is the one with fan plugs listed.
            for board in boards() {
                let gives = board.board.as_ref().map_or(&[][..], |b| &b.fan_volts);
                if !gives.is_empty() && !gives.contains(volts) {
                    let volts = if volts == "VIN" { "24 V" } else { &volts.replace('V', " V") };
                    return Err(format!(
                        "The {} needs {volts}, and the {} has no such plug.",
                        fan.name, board.name
                    ));
                }
            }
        }
        Ok(())
    }

    fn conflicts<'a>(
        &'a self,
        build: &'a [Piece],
        level: &'a str,
    ) -> impl Iterator<Item = (&'a Part, &'a Conflict, &'a Part)> {
        build.iter().map(|p| self.part(p)).flat_map(move |part| {
            part.conflicts.iter().filter(move |c| c.level == level).filter_map(move |c| {
                let hit = build.iter().map(|q| self.part(q)).find(|q| c.with.iter().any(|t| q.is(t)));
                hit.map(|hit| (part, c, hit))
            })
        })
    }

    /// The part of this kind and everything that hangs on it.
    fn under(&self, build: &[Piece], kind: &str) -> Vec<&Part> {
        let Some(root) = build.iter().find(|p| self.part(p).kind == kind) else {
            return Vec::new();
        };
        let all = build.iter().filter(|p| p.id == root.id || hangs_on(p, &root.id, build));
        all.map(|p| self.part(p)).collect()
    }

    /// The machine's numbers with these parts, and what has to stay a guess. Everything is worked
    /// out from the real printer, so the order of swaps doesn't matter.
    fn fit(&self, build: &[Piece]) -> Result<(Fit, Vec<String>), String> {
        let mut fit = self.real_fit.clone();
        let mut notes = Vec::new();
        let of_kind = |list: &[Piece], kind: &str| {
            let id = &list.iter().find(|p| self.part(p).kind == kind)?.part;
            Some(&self.catalog[id])
        };

        // Weight
        let grams = |list: &[&Part]| list.iter().filter_map(|p| p.mass.g).sum::<f64>();
        let ids = |list: &[&Part]| -> Vec<String> { list.iter().map(|p| p.id.clone()).collect() };
        let kg_more = |kind: &str| {
            (grams(&self.under(build, kind)) - grams(&self.under(&self.real, kind))) * 1e-3
        };
        fit.extra_mass_kg += kg_more("carriage");
        fit.gantry_kg += kg_more("gantry");
        let (new, old) = (self.under(build, "gantry"), self.under(&self.real, "gantry"));
        let (new_ids, old_ids) = (ids(&new), ids(&old));
        let come = new.iter().filter(|p| !old_ids.contains(&p.id));
        let gone = old.iter().filter(|p| !new_ids.contains(&p.id));
        let differ: Vec<&&Part> = come.chain(gone).collect();
        let named = |wanted: fn(&Mass) -> bool| -> Vec<&str> {
            differ.iter().filter(|p| wanted(&p.mass)).map(|p| p.name.as_str()).collect()
        };
        let missing = named(|m| m.g.is_none());
        if !missing.is_empty() {
            let these = list(&missing);
            notes.push(format!("The catalog has no weight for these, so they aren't counted: {these}."));
        }
        let guessed = named(|m| m.g.is_some() && m.known == GUESS);
        if !guessed.is_empty() {
            notes.push(format!("These weights are guesses: {}.", list(&guessed)));
        }

        // Gears
        if let (Some(new), Some(old)) = (of_kind(build, "extruder"), of_kind(&self.real, "extruder")) {
            let drive = |p: &Part| (p.text("extruder", "rotation_distance"), p.text("extruder", "gear_ratio"));
            // The same gears feed as they always did, whatever the case around them.
            if new.id != old.id && (drive(new) != drive(old) || drive(new).0.is_none()) {
                let (Some(turn), gears) = drive(new) else {
                    return Err(format!(
                        "The catalog doesn't say how far the {} feeds for a turn of its motor \
                         (rotation_distance), so the simulator can't run it.",
                        new.name
                    ));
                };
                fit.rotation_distance = number(&turn)?;
                fit.gear_ratio = gears.map_or(Ok(1.0), |g| ratio(&g))?;
                for option in ["rotation_distance", "gear_ratio"] {
                    if let Some(e) = new.entry("extruder", option) {
                        new.own_up(option, &e.known, &e.check, &mut notes);
                    }
                }
            }
        }

        // Probe
        let taps = |list: &[Piece]| list.iter().any(|p| self.part(p).is(NOZZLE_PROBE));
        fit.tap_carriage = taps(build);
        if taps(&self.real) && !fit.tap_carriage {
            fit.tap_lift_mm = 0.0;
            notes.push(
                "There's no probe now. Homing Z would drive the nozzle into the bed, as it would on \
                 the real printer."
                    .into(),
            );
        }

        // Hotend
        if let (Some(new), Some(old)) = (of_kind(build, "hotend"), of_kind(&self.real, "hotend")) {
            if new.id != old.id {
                let mut unknown = Vec::new();
                match new.physics("heater_w") {
                    Some(w) => {
                        let (hot, cold) = (HEATER_RATED_C, 25.0);
                        fit.heater_w = w * (1.0 + self.ptc() * (hot - cold));
                    }
                    None => unknown.push("heater power"),
                }
                match new.physics("block_j_k") {
                    Some(j_k) => fit.block_j_k = j_k,
                    None => unknown.push("heat capacity"),
                }
                match new.physics("nozzle_mm") {
                    Some(mm) => {
                        let was = old.physics("nozzle_mm").unwrap_or(USUAL_NOZZLE_MM);
                        fit.nozzle_mm = mm;
                        fit.lag_s *= (was / mm).powi(NOZZLE_POWER);
                    }
                    None => unknown.push("nozzle size"),
                }
                for (what, called) in
                    [("heater_w", "heater power"), ("block_j_k", "heat capacity"), ("nozzle_mm", "nozzle size")]
                {
                    new.own_up_physics(what, called, &mut notes);
                }
                if !unknown.is_empty() {
                    notes.push(format!(
                        "The catalog doesn't give the {}'s {}, so that stays as it was.",
                        new.name, list(&unknown)
                    ));
                }
            }
        }

        // Fans
        for (role, loss) in [("fan", &mut fit.part_fan_w_k), ("hotend_fan", &mut fit.hotend_fan_w_k)] {
            let fans = |list: &[Piece]| -> Vec<&Part> {
                let fans = list.iter().map(|p| &self.catalog[&p.part]);
                fans.filter(|p| p.role.as_deref() == Some(role)).collect()
            };
            let (new, old) = (fans(build), fans(&self.real));
            if ids(&new) == ids(&old) {
                continue;
            }
            let air = |fans: &[&Part]| -> Option<f64> { fans.iter().map(|f| f.physics("airflow_cfm")).sum() };
            match (air(&new), air(&old)) {
                (Some(air), Some(was)) if was > 0.0 => {
                    *loss *= (air / was).powf(COOLING_POWER);
                    let mut fans: Vec<&Part> = new.iter().chain(&old).copied().collect();
                    fans.sort_by_key(|f| &f.id);
                    fans.dedup_by_key(|f| &f.id);
                    fans.iter().for_each(|f| f.own_up_physics("airflow_cfm", "airflow", &mut notes));
                }
                _ => {
                    let what = if role == "fan" { "print" } else { "heat break" };
                    let missing = new.iter().chain(&old).filter(|f| f.physics("airflow_cfm").is_none());
                    let missing: Vec<&str> = missing.map(|f| f.name.as_str()).collect();
                    notes.push(if missing.is_empty() {
                        format!("The {what} cools as before: one of the builds has no fan for it.")
                    } else {
                        format!("The {what} cools as before: the catalog has no airflow for {}.", list(&missing))
                    });
                }
            }
        }

        for (part, c, hit) in self.conflicts(build, "collides") {
            notes.push(format!(
                "The {} can hit the {} on the real printer; the simulation doesn't check. {}",
                part.name, hit.name, c.why
            ));
        }
        let board = |list: &[Piece]| {
            let boards = self.under(list, "carriage").into_iter();
            boards.filter(|p| p.kind == "board").map(|p| p.name.clone()).next()
        };
        let (new, old) = (board(build), board(&self.real));
        if let (true, Some(new), Some(old)) = (new != old, &new, &old) {
            notes.push(format!(
                "The simulation still runs the {old}, so leave its pins and canbus_uuid alone here. A \
                 real {new} needs both changed."
            ));
        }
        Ok((fit, notes))
    }

    fn ptc(&self) -> f64 {
        HeatConfig::default().core_ptc_per_k
    }

    /// The differences a person could notice.
    fn changes(&self, old: &Fit, new: &Fit) -> Vec<String> {
        let mut out = Vec::new();
        let more = |old: f64, new: f64| if new > old { "more" } else { "less" };
        let grams = (new.extra_mass_kg - old.extra_mass_kg) * 1e3;
        if grams.abs() >= 0.5 {
            let (hz, kg) = self.ringing;
            let at = |f: &Fit, i: usize| hz[i] * (kg[i] / (kg[i] + f.extra_mass_kg)).sqrt();
            out.push(format!(
                "The toolhead weighs {:.0} g {}. It rings at {:.1} Hz in X and {:.1} in Y, not {:.1} and {:.1}.",
                grams.abs(), more(0.0, grams), at(new, 0), at(new, 1), at(old, 0), at(old, 1)
            ));
        }
        let rest = (new.gantry_kg - old.gantry_kg) * 1e3 - grams;
        if rest.abs() >= 0.5 {
            let word = if rest > 0.0 { "heavier" } else { "lighter" };
            out.push(format!("The rest of the gantry is {:.0} g {word}.", rest.abs()));
        }
        if (new.mm_per_turn() - old.mm_per_turn()).abs() > 1e-9 {
            out.push(format!(
                "A turn of the extruder's motor feeds {:.2} mm of filament, not {:.2}.",
                new.mm_per_turn(), old.mm_per_turn()
            ));
        }
        if new.tap_lift_mm != old.tap_lift_mm {
            let there = new.tap_lift_mm > 0.0;
            out.push(if there { "Tap is back, and probes with the nozzle." } else { "Tap is gone." }.into());
        }
        for (what, unit, old, new) in [
            ("The hotend's heater gives", "W cold", old.heater_w, new.heater_w),
            ("The heater block and nozzle hold", "J/K", old.block_j_k, new.block_j_k),
            ("The nozzle is", "mm", old.nozzle_mm, new.nozzle_mm),
        ] {
            if (new - old).abs() > 1e-9 {
                let digits = if new < 1.0 { 1 } else { 0 };
                out.push(format!("{what} {new:.digits$} {unit}, not {old:.digits$}."));
            }
        }
        for (what, old, new) in [
            ("The part fan cools the nozzle", old.part_fan_w_k, new.part_fan_w_k),
            ("The hotend fan cools the heat break", old.hotend_fan_w_k, new.hotend_fan_w_k),
        ] {
            if (new / old - 1.0).abs() > 0.005 {
                out.push(format!("{what} {:.0}% {}.", 100.0 * (new / old - 1.0).abs(), more(old, new)));
            }
        }
        if out.is_empty() {
            out.push("Nothing the simulation measures is different.".into());
        }
        out
    }

    /// Settings that don't match these parts: sections nothing uses any more, what each new part
    /// asks for, and the extruder's gears.
    fn config(&self, build: &[Piece], fit: &Fit, klipper: Option<&Value>) -> Vec<Setting> {
        let mut rows: Vec<Setting> = Vec::new();
        let has_section = |s: &str| klipper.is_none_or(|k| k.get(s).is_some());
        let now = |section: &str, option: &Option<String>| -> Option<String> {
            let v = klipper?.get(section)?.get(option.as_deref()?.to_lowercase())?;
            Some(v.as_str().map_or_else(|| v.to_string(), str::to_string))
        };
        let gone: Vec<&Piece> = self.real.iter().filter(|p| !build.iter().any(|q| q.same(p))).collect();
        for p in &gone {
            for s in &p.config {
                if !build.iter().any(|q| q.config.contains(s)) && has_section(s) {
                    rows.push(Setting {
                        section: s.clone(),
                        option: None,
                        action: "remove".into(),
                        now: None,
                        needs: None,
                        why: format!("The {} is gone, and nothing here replaces it.", self.part(p).name),
                        known: None,
                    });
                }
            }
        }
        for p in build {
            let part = self.part(p);
            let is_real = self.real.iter().any(|q| q.same(p));
            for e in &part.config {
                let gears = part.kind == "extruder" && e.section == "extruder"
                    && matches!(e.option.as_deref(), Some("rotation_distance" | "gear_ratio"));
                let ours = ["set-from-board", "keep"].contains(&e.action.as_str());
                if ours || (is_real && (!gears || klipper.is_none())) {
                    continue;
                }
                let sections = self.sections(&e.section, p, build, klipper);
                for section in sections {
                    let has = now(&section, &e.option);
                    let mut row = Setting {
                        section,
                        option: e.option.clone(),
                        action: e.action.clone(),
                        now: has.clone(),
                        needs: e.value.as_ref().map(shown),
                        why: e.why.clone(),
                        known: Some(e.known.clone()),
                    };
                    if gears {
                        // What the simulated extruder really does, which the config should say.
                        let (is, text) = if e.option.as_deref() == Some("gear_ratio") {
                            (fit.gear_ratio, row.needs.clone())
                        } else {
                            (fit.rotation_distance, Some(fit.rotation_distance.to_string()))
                        };
                        let says = has.as_deref().map(|h| ratio(h).unwrap_or(f64::NAN));
                        let right = says.unwrap_or(1.0);
                        if (right / is - 1.0).abs() < 1e-6 && klipper.is_some() {
                            if is_real || e.action != "set" || has == e.value.as_ref().map(shown) {
                                continue;
                            }
                            row.action = "check".into();
                            row.needs = None;
                            row.why += " Until then, keep yours: it was calibrated for the same gears.";
                        } else {
                            row.action = if text.is_some() { "set" } else { "remove" }.into();
                            row.needs = text;
                        }
                    } else {
                        let present = has.is_some() || klipper.is_none();
                        let already = |v: &String| has.as_ref().is_some_and(|h| alike(h, v));
                        let skip = match row.action.as_str() {
                            "add" => false,
                            "remove" => !present,
                            _ => !has_section(&row.section),
                        };
                        if skip || (row.action == "set" && row.needs.as_ref().is_some_and(already)) {
                            continue;
                        }
                    }
                    // Two parts asking for the same thing make one row
                    let twin = |r: &&mut Setting| {
                        (&r.section, &r.option, &r.action, &r.needs)
                            == (&row.section, &row.option, &row.action, &row.needs)
                    };
                    match rows.iter_mut().find(twin) {
                        Some(r) if r.why.contains(&row.why) => {}
                        Some(r) => r.why = format!("{} {}", r.why, row.why),
                        None => rows.push(row),
                    }
                }
            }
        }
        rows
    }

    /// `neopixel` in a part's file means the neopixel section that drives it on this printer.
    fn sections(&self, name: &str, p: &Piece, build: &[Piece], klipper: Option<&Value>) -> Vec<String> {
        if klipper.is_some_and(|k| k.get(name).is_some()) {
            return vec![name.into()];
        }
        let mut out: Vec<String> = Vec::new();
        for q in build.iter().filter(|q| q.id == p.id || hangs_on(q, &p.id, build)) {
            for s in q.config.iter().filter(|s| s.split(' ').next() == Some(name)) {
                if !out.contains(s) {
                    out.push(s.clone());
                }
            }
        }
        if out.is_empty() { vec![name.into()] } else { out }
    }
}

fn hangs_on(p: &Piece, id: &str, build: &[Piece]) -> bool {
    let mut on = p.on.as_deref();
    for _ in 0..build.len() {
        match on {
            Some(o) if o == id => return true,
            Some(o) => on = build.iter().find(|q| q.id == o).and_then(|q| q.on.as_deref()),
            None => return false,
        }
    }
    false
}

/// Sections that drove the parts this one replaces: those of the same kind that are gone.
fn inherited(
    new: &Piece,
    kept: &[Piece],
    real: &[Piece],
    catalog: &BTreeMap<String, Part>,
) -> Vec<String> {
    let Some(part) = catalog.get(&new.part) else { return Vec::new() };
    let gone = real.iter().filter(|p| !kept.iter().any(|k| k.id == p.id));
    let same = gone.filter(|p| {
        catalog.get(&p.part).is_some_and(|old| {
            old.kind == part.kind && old.role == part.role && (part.kind != "sensor" || old.id == part.id)
        })
    });
    let mut out: Vec<String> = Vec::new();
    for s in same.flat_map(|p| &p.config) {
        if !out.contains(s) {
            out.push(s.clone());
        }
    }
    out
}

/// Filament for a turn of the motor, as Klipper is set.
fn klippers_mm_per_turn(klipper: &Value) -> Option<f64> {
    let extruder = klipper.get("extruder")?;
    let gears = extruder.get("gear_ratio").map_or(Some(1.0), |g| ratio(g.as_str()?).ok())?;
    Some(number(extruder.get("rotation_distance")?.as_str()?).ok()? / gears)
}

fn number(text: &str) -> Result<f64, String> {
    let n = text.trim().parse::<f64>().ok().filter(|n| *n > 0.0 && n.is_finite());
    n.ok_or(format!("The catalog's \"{text}\" isn't a distance."))
}

/// Klipper's gear ratios: "9:1" or "80:20, 3:1". A plain number is itself.
fn ratio(text: &str) -> Result<f64, String> {
    text.split(',').try_fold(1.0, |all, pair| {
        let (a, b) = pair.split_once(':').unwrap_or((pair, "1"));
        Ok(all * number(a)? / number(b)?)
    })
}

fn alike(a: &str, b: &str) -> bool {
    match (a.trim().parse::<f64>(), b.trim().parse::<f64>()) {
        (Ok(a), Ok(b)) => (a - b).abs() < 1e-9,
        _ => a.replace(' ', "") == b.replace(' ', ""),
    }
}

// ---------------------------------------------------------------------------------- the machine

impl Machine {
    /// Fits other parts. Refused unless the printer is still, cold and off, as a person would want
    /// it; `opens_path` also needs the filament out.
    pub(crate) fn refit(&mut self, t: Ns, fit: &Fit, opens_path: bool) -> Result<(), String> {
        self.advance(t);
        self.heat.advance(t);
        self.check_still(t)?;
        for (i, h) in self.cfg.heaters.iter().enumerate() {
            let name = if h.heats == Heats::Nozzle { "hotend" } else { "bed" };
            if self.heat.duty(i) > 0.0 {
                return Err(format!("The {name} heater is on. Turn it off and let it cool first."));
            }
        }
        for (what, place) in [("nozzle", Place::Nozzle), ("print sheet", Place::BedSurface)] {
            let c = self.heat.at(place);
            if c >= TOUCH_C {
                return Err(format!(
                    "The {what} is at {c:.0} °C. Let it cool below {TOUCH_C:.0} °C first."
                ));
            }
        }
        if opens_path && self.filament.is_loaded() {
            return Err("There's filament in the extruder. Unload it first.".into());
        }
        if self.nozzle_at(t).lift > 0.0 {
            return Err("The nozzle is resting on the bed. Raise it first.".into());
        }

        let c = &mut self.cfg;
        c.resonance.extra_mass_kg = fit.extra_mass_kg;
        c.gantry.mass_kg = fit.gantry_kg;
        c.tap.max_lift_mm = fit.tap_lift_mm;
        c.tap.carriage = fit.tap_carriage;
        if !fit.tap_carriage {
            self.faults.retain(|f| *f != Fault::TapStuck);
        }
        c.filament.lag_s = fit.lag_s;
        c.heat.nozzle_j_k = fit.block_j_k;
        c.heat.nozzle_fan_loss_w_k = fit.part_fan_w_k;
        c.heat.toolhead_fan_loss_w_k = fit.hotend_fan_w_k;
        if let Some(h) = c.heaters.iter_mut().find(|h| h.heats == Heats::Nozzle) {
            h.power_w = fit.heater_w;
        }
        self.heat.refit(&self.cfg.heat, &self.cfg.heaters);
        self.filament.set_lag(fit.lag_s);
        self.filament.set_temperature(self.heat.nozzle_c());
        if let Some(e) = self.drive.extruder {
            self.motors[e].regear(fit.rotation_distance, fit.gear_ratio);
            self.cfg.motors[e] = self.motors[e].cfg.clone();
        }
        self.respring();
        Ok(())
    }
}
