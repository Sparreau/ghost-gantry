//! A filament changer: lanes that share one tube to the toolhead, the buffer in that tube, and the
//! cutter. Heights are measured up from the nozzle along the filament's path, as everywhere else.
//!
//! The lane's gears and the extruder's gears each move their own end of the filament. The buffer
//! holds the difference. When it's full or empty, the weaker motor's gears slip.

use crate::config::{err, ConfigError};
use crate::filament::{Filament, Stuff};
use crate::heat::gaussian;
use crate::state::Spool;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The extruder takes hold once the filament is pushed against its gears this hard.
const TOUCH_MM: f64 = 0.2;
/// Filament that still comes off a tangled spool before it pulls tight.
const TANGLE_SLACK_MM: f64 = 3.0;
/// Colder than this height the filament keeps its shape. Below it, pulling it out leaves a thread
/// and a blob on its tip, unless it's cut.
const MOLTEN_MM: f64 = 20.0;
/// GUESS: a cold end melts in this many seconds. Happy Hare pushes a freshly cut one down there and
/// straight out again, which leaves it clean.
const MELTS_S: f64 = 3.0;
/// Share of the lever's travel at which the blade has gone through, and at which it's back.
const THROUGH: f64 = 0.9;
const BACK: f64 = 0.5;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangerConfig {
    pub lanes: Vec<LaneConfig>,
    /// Extruder's gears to the combiner, where the lanes meet.
    pub shared_tube_mm: f64,
    /// Lane's gears to its two switches: the entry before them, the exit after them.
    pub entry_mm: f64,
    pub exit_mm: f64,
    /// Filament the buffer takes up between its two ends.
    pub buffer_mm: f64,
    /// Chance that a tip with a blob on it jams at the extruder's gears.
    #[serde(default = "blob_jams")]
    pub blob_jams: f64,
    pub cutter: Option<CutterConfig>,
    #[serde(default)]
    pub washout: crate::color::WashoutConfig,
}
fn blob_jams() -> f64 {
    0.4
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaneConfig {
    /// Name of its motor, which `drives = "lane"`.
    pub motor: String,
    /// Combiner to the lane's gears.
    pub tube_mm: f64,
    /// What's in it at the start, parked just before the exit switch.
    pub spool: Option<LaneSpool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LaneSpool {
    pub material: String,
    pub color: String,
    #[serde(default = "diameter")]
    pub diameter_mm: f64,
    #[serde(default = "length")]
    pub length_mm: f64,
}
fn diameter() -> f64 {
    1.75
}
fn length() -> f64 {
    330_000.0
}

/// A blade on a lever that the toolhead drives against an arm at the left end of the gantry.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CutterConfig {
    pub blade_mm: f64,
    /// Toolhead X where the lever touches the arm, and where it's fully pressed.
    pub touch_x: f64,
    pub pressed_x: f64,
    /// Push on the lever, fully pressed, with a new blade.
    pub force_n: f64,
    /// Cuts the blade has made already, and how many it's good for.
    #[serde(default)]
    pub cuts: u32,
    pub good_for: u32,
}

impl ChangerConfig {
    pub fn check(&self, gears_mm: f64) -> Result<(), ConfigError> {
        if self.lanes.is_empty() || self.lanes.len() > crate::color::TOOLS as usize {
            return err(format!("changer.lanes: 1 to {}", crate::color::TOOLS));
        }
        if self.shared_tube_mm <= 0.0 || self.buffer_mm <= 0.0 || self.entry_mm < 0.0 {
            return err("changer: lengths must be positive");
        }
        for l in &self.lanes {
            if l.tube_mm <= self.exit_mm || self.exit_mm <= 1.0 {
                return err(format!("changer lane {}: its tube ends before its exit switch", l.motor));
            }
            if let Some(s) = &l.spool {
                if crate::config::material(&s.material).is_none() {
                    return err(format!("changer: unknown material \"{}\"", s.material));
                }
                if crate::color::parse_hex(&s.color).is_none() {
                    return err(format!("changer: \"{}\" isn't a color like #1c1c1e", s.color));
                }
            }
        }
        if let Some(c) = &self.cutter {
            if c.blade_mm >= gears_mm || c.touch_x <= c.pressed_x || c.good_for == 0 {
                return err("changer.cutter: the blade is below the extruder's gears, and it's pressed \
                            by moving left");
            }
        }
        Ok(())
    }
}

/// One spool's filament. Its two ends move on their own while the buffer is taking up slack.
struct Strand {
    tip: f64,
    tail: f64,
    /// It has a thread and a blob where a clean end should be.
    blob: bool,
    /// Since when its tip has been where plastic melts.
    hot_since: Option<f64>,
    /// The blob is caught at the extruder's gears.
    jammed: bool,
}

struct Lane {
    /// Height of its gears.
    gears: f64,
    strand: Option<Strand>,
    pub spool: Option<Spool>,
    stuff: Option<Stuff>,
    /// Turned by its motor so far, as last seen.
    turned: Option<f64>,
    slipped: f64,
}

impl Lane {
    fn gripped(&self) -> bool {
        self.strand.as_ref().is_some_and(|s| s.tip <= self.gears && s.tail >= self.gears)
    }

    fn covers(&self, height: f64) -> bool {
        self.strand.as_ref().is_some_and(|s| s.tip <= height && height <= s.tail)
    }
}

#[derive(Default)]
struct Blade {
    cuts: u32,
    failed: u32,
    /// Share of the lever's travel, and whether this push has cut already.
    pressed: f64,
    spent: bool,
}

/// Faults a person can switch on. They act on the lane in use at that moment.
#[derive(Default)]
struct Faults {
    /// This lane's filament won't move past its gears, either way.
    stuck: Option<usize>,
    /// This lane's spool gives this much more.
    tangled: Option<(usize, f64)>,
    blunt: bool,
}

pub struct Changer {
    cfg: ChangerConfig,
    gears_mm: f64,
    combiner: f64,
    lanes: Vec<Lane>,
    /// The lane whose filament the extruder holds.
    engaged: Option<usize>,
    /// The lane that moved last.
    current: usize,
    /// Filament the buffer has taken up. 0 is pulled tight, `buffer_mm` is pushed full.
    slack: f64,
    blade: Blade,
    faults: Faults,
    tries: u64,
    ran_out: bool,
    /// The latest thing that went wrong, for people.
    trouble: Option<(f64, String)>,
}

impl Changer {
    pub fn new(cfg: ChangerConfig, gears_mm: f64) -> Self {
        let combiner = gears_mm + cfg.shared_tube_mm;
        let lanes = cfg
            .lanes
            .iter()
            .map(|l| Lane {
                gears: combiner + l.tube_mm,
                strand: None,
                spool: None,
                stuff: None,
                turned: None,
                slipped: 0.0,
            })
            .collect();
        let blade = Blade { cuts: cfg.cutter.as_ref().map_or(0, |c| c.cuts), ..Blade::default() };
        let mut changer = Self {
            gears_mm,
            combiner,
            lanes,
            engaged: None,
            current: 0,
            slack: 0.0,
            blade,
            faults: Faults::default(),
            tries: 0,
            ran_out: false,
            trouble: None,
            cfg,
        };
        for (i, l) in changer.cfg.lanes.clone().iter().enumerate() {
            let Some(s) = &l.spool else { continue };
            let spool = Spool {
                tool: i as u8,
                material: s.material.clone(),
                color: s.color.clone(),
                diameter: s.diameter_mm,
                length_mm: s.length_mm,
            };
            changer.insert(spool);
            let parked = changer.lanes[i].gears - changer.cfg.exit_mm + 1.0;
            changer.lanes[i].strand.as_mut().expect("just inserted").tip = parked;
        }
        changer
    }

    /// Whether a spool's end has gone through the extruder since the last call.
    pub fn take_ran_out(&mut self) -> bool {
        std::mem::take(&mut self.ran_out)
    }

    /// Fraction of the buffer's travel: 0 pulled tight, 1 pushed full.
    pub fn buffer(&self) -> f64 {
        (self.slack / self.cfg.buffer_mm).clamp(0.0, 1.0)
    }

    pub fn at_entry(&self, lane: usize) -> bool {
        self.lanes.get(lane).is_some_and(|l| l.covers(l.gears + self.cfg.entry_mm))
    }

    pub fn at_exit(&self, lane: usize) -> bool {
        self.lanes.get(lane).is_some_and(|l| l.covers(l.gears - self.cfg.exit_mm))
    }

    /// The filament the extruder holds.
    pub fn spool(&self) -> Option<Spool> {
        let l = &self.lanes[self.engaged?];
        let left = l.strand.as_ref().map_or(0.0, |s| s.tail - s.tip);
        Some(Spool { length_mm: left.max(0.0), ..l.spool.clone()? })
    }

    pub fn spools(&self) -> impl Iterator<Item = &Spool> {
        self.lanes.iter().filter_map(|l| l.spool.as_ref())
    }

    fn note(&mut self, t: f64, what: String) {
        self.trouble = Some((t, what));
    }

    // ---- Moving ----

    /// One tick. `turned` gives how far a lane's motor has turned its gears in all, in mm of
    /// filament; `extruder` is what the extruder's gears turned in this tick. Returns the length
    /// that came out of the nozzle.
    pub fn tick(
        &mut self,
        t: f64,
        turned: impl Fn(usize) -> f64,
        extruder: f64,
        filament: &mut Filament,
    ) -> f64 {
        for i in 0..self.lanes.len() {
            let now = turned(i);
            let moved = now - self.lanes[i].turned.replace(now).unwrap_or(now);
            if moved != 0.0 {
                self.current = i;
                self.turn_lane(t, i, moved);
            }
        }
        self.turn_extruder(t, extruder, filament)
    }

    /// How much of `want` a lane's spool side allows, forward or back.
    fn allowed(&mut self, lane: usize, want: f64) -> f64 {
        if self.faults.stuck == Some(lane) {
            return 0.0;
        }
        match &mut self.faults.tangled {
            Some((l, left)) if *l == lane => {
                let get = want.min(*left);
                *left -= get;
                get
            }
            _ => want,
        }
    }

    fn turn_lane(&mut self, t: f64, i: usize, want: f64) {
        if !self.lanes[i].gripped() {
            return;
        }
        let get = self.allowed(i, want);
        let mut slipped = want.abs() - get.abs();
        let engaged = self.engaged == Some(i);
        let shared_by_another = (0..self.lanes.len()).any(|j| {
            j != i && self.lanes[j].strand.as_ref().is_some_and(|s| s.tip < self.combiner)
        });
        let gears = self.lanes[i].gears;
        let tip = self.lanes[i].strand.as_ref().expect("gripped").tip;
        let stop = if shared_by_another && tip >= self.combiner { self.combiner } else { self.gears_mm };
        let (mut tip_moves, mut tail_moves) = (0.0, get);
        if get > 0.0 {
            // Forward: as far as the tip can go, then into the buffer.
            let free = if engaged { 0.0 } else { get.min((tip - stop).max(0.0)) };
            tip_moves = free;
            let rest = get - free;
            if rest > 0.0 {
                let buffered = stop == self.gears_mm;
                let room = if buffered { self.cfg.buffer_mm - self.slack } else { 0.0 };
                let taken = rest.min(room);
                self.slack += taken;
                slipped += rest - taken;
                tail_moves = free + taken;
                if !buffered && rest > taken && slipped > 0.0 {
                    self.collide(t, i);
                }
            }
        } else {
            // Back: out of the buffer first, then the tip, unless the extruder holds it.
            let back = -get;
            let blocked = engaged || tip <= self.gears_mm;
            let from_buffer = if blocked { back.min(self.slack) } else { 0.0 };
            self.slack -= from_buffer;
            let rest = back - from_buffer;
            if engaged {
                slipped += rest;
                tail_moves = -from_buffer;
            } else {
                tip_moves = -rest.min(gears - tip);
                tail_moves = tip_moves - from_buffer;
            }
        }
        let lane = &mut self.lanes[i];
        lane.slipped += slipped;
        let s = lane.strand.as_mut().expect("gripped");
        s.tip -= tip_moves;
        s.tail -= tail_moves;
        if s.tip > self.gears_mm {
            s.jammed = false;
        }
    }

    fn collide(&mut self, t: f64, lane: usize) {
        if !self.trouble.as_ref().is_some_and(|w| t - w.0 < 5.0) {
            self.note(t, format!("Lane {lane}'s filament hit another one in the combiner"));
        }
    }

    fn turn_extruder(&mut self, t: f64, want: f64, filament: &mut Filament) -> f64 {
        if self.engaged.is_none() && want > 0.0 && self.slack > TOUCH_MM {
            self.engage(t, filament);
        }
        let Some(i) = self.engaged else {
            return filament.tick(want);
        };
        // Forward: what the buffer holds, and then what the lane's gears and spool give.
        let mut get = want;
        let mut held_back = 0.0;
        if want > self.slack {
            let need = want - self.slack;
            let given = self.allowed(i, need);
            held_back = need - given;
            get = want - held_back;
        } else if want < 0.0 && self.faults.stuck == Some(i) {
            get = want.max(self.slack - self.cfg.buffer_mm);
            held_back = get - want;
        }
        let before = filament.fed_mm;
        let out = filament.tick(get);
        filament.slipped_mm += held_back;
        let moved = filament.fed_mm - before;

        let on_gears = self.lanes[i].gripped();
        let s = self.lanes[i].strand.as_mut().expect("engaged");
        self.slack -= moved;
        // Beyond either end of the buffer the extruder drags the filament through the lane's gears.
        let dragged = self.slack - self.slack.clamp(0.0, self.cfg.buffer_mm);
        self.slack -= dragged;
        s.tail += dragged;
        if !on_gears {
            // The end of the spool has left the lane's gears. Nothing holds it back.
            s.tail -= self.slack;
            self.slack = 0.0;
        }
        s.tip = filament.tip();
        filament.set_tail(s.tail);
        if filament.is_molten_at(MOLTEN_MM) {
            s.blob |= t - *s.hot_since.get_or_insert(t) >= MELTS_S;
        } else {
            s.hot_since = None;
        }
        if !filament.is_loaded() {
            // The end has gone past the extruder's gears.
            self.lanes[i].strand = None;
            self.lanes[i].spool = None;
            self.engaged = None;
            self.note(t, format!("Lane {i}'s spool ran out"));
            self.ran_out = true;
        } else if filament.let_go() {
            s.tip = self.gears_mm;
            self.engaged = None;
        }
        out
    }

    /// The extruder's gears catch the filament pushed against them.
    fn engage(&mut self, t: f64, filament: &mut Filament) {
        let gears = self.gears_mm;
        let at_gears = |l: &Lane| l.strand.as_ref().is_some_and(|s| s.tip <= gears + 1e-6);
        let Some(i) = self.lanes.iter().position(at_gears) else { return };
        let stuff = self.lanes[i].stuff.expect("a strand is made of something");
        let s = self.lanes[i].strand.as_mut().expect("at the gears");
        if s.jammed {
            return;
        }
        if s.blob {
            self.tries += 1;
            // Even odds are a gaussian above zero; this turns one into a chance.
            let roll = 0.5 * (1.0 + erf(gaussian(0x7a11 ^ self.tries) / std::f64::consts::SQRT_2));
            if roll < self.cfg.blob_jams {
                s.jammed = true;
                self.note(t, format!("Lane {i}'s filament jammed at the extruder: its tip has a blob"));
                return;
            }
        }
        filament.insert(s.tail - gears, stuff);
        self.engaged = Some(i);
    }

    // ---- The cutter ----

    /// The toolhead is at `x`. Returns the lever's push on it, in newtons towards +X.
    pub fn press(&mut self, t: f64, x: f64, filament: &mut Filament) -> f64 {
        let Some(c) = &self.cfg.cutter else { return 0.0 };
        let pressed = ((c.touch_x - x) / (c.touch_x - c.pressed_x)).clamp(0.0, 1.2);
        if pressed == 0.0 && self.blade.pressed == 0.0 {
            return 0.0;
        }
        self.blade.pressed = pressed;
        let worn = self.blade.cuts as f64 / c.good_for as f64;
        let force = pressed * c.force_n * (1.0 + worn);
        if pressed < BACK {
            self.blade.spent = false;
        } else if pressed >= THROUGH && !self.blade.spent {
            self.blade.spent = true;
            self.cut(t, filament);
        }
        force
    }

    fn cut(&mut self, t: f64, filament: &mut Filament) {
        let c = self.cfg.cutter.as_ref().expect("pressed");
        if !filament.crosses(c.blade_mm) {
            return;
        }
        let blade = c.blade_mm;
        let worn = self.blade.cuts as f64 / c.good_for as f64;
        self.blade.cuts += 1;
        // A blade past its life leaves more and more cuts hanging by a thread.
        let chance = (0.5 * (worn - 1.0)).clamp(0.0, 0.9);
        let roll = 0.5 * (1.0 + erf(gaussian(0xb1ade ^ self.blade.cuts as u64) / std::f64::consts::SQRT_2));
        if self.faults.blunt || roll < chance {
            self.blade.failed += 1;
            self.note(t, "The cutter didn't get through the filament".into());
            return;
        }
        filament.cut_off(blade);
        if let Some(s) = self.engaged.and_then(|i| self.lanes[i].strand.as_mut()) {
            s.blob = false;
            s.hot_since = None;
            s.tip = filament.tip();
        }
    }

    pub fn new_blade(&mut self) {
        self.blade = Blade::default();
    }

    // ---- Hands ----

    /// Push a new spool's end into its lane, as far as the gears.
    fn insert(&mut self, spool: Spool) {
        let m = crate::config::material(&spool.material).expect("checked: a known material");
        let l = &mut self.lanes[spool.tool as usize];
        l.stuff = Some(crate::hands::stuff(spool.tool, spool.diameter, m));
        l.strand = Some(Strand {
            tip: l.gears,
            tail: l.gears + spool.length_mm,
            blob: false,
            hot_since: None,
            jammed: false,
        });
        l.spool = Some(spool);
    }

    pub fn load(&mut self, spool: Spool) -> Result<(), String> {
        let lanes = self.lanes.len();
        let Some(l) = self.lanes.get(spool.tool as usize) else {
            return Err(format!("There are {lanes} lanes, 0 to {}.", lanes - 1));
        };
        if l.strand.is_some() {
            return Err(format!("Lane {} already has filament in it. Take it out first.", spool.tool));
        }
        self.insert(spool);
        Ok(())
    }

    pub fn unload(&mut self, lane: u8) -> Result<(), String> {
        let l = self.lanes.get_mut(lane as usize).ok_or(format!("There is no lane {lane}."))?;
        let Some(s) = &l.strand else {
            return Err(format!("Lane {lane} has no filament."));
        };
        if s.tip < l.gears - 1e-6 && s.tail >= l.gears {
            return Err(format!(
                "Lane {lane}'s gears still hold the filament. Press the lane's eject button first."
            ));
        }
        if self.engaged == Some(lane as usize) {
            return Err("The extruder still grips the filament.".into());
        }
        l.strand = None;
        l.spool = None;
        for f in [self.faults.stuck, self.faults.tangled.map(|t| t.0)] {
            if f == Some(lane as usize) {
                self.faults.stuck = self.faults.stuck.filter(|s| *s != lane as usize);
                self.faults.tangled = self.faults.tangled.filter(|t| t.0 != lane as usize);
            }
        }
        Ok(())
    }

    /// The lane in use: the one the extruder holds, or else the one that moved last.
    fn in_use(&self) -> usize {
        self.engaged.unwrap_or(self.current)
    }

    pub fn set_tangled(&mut self, on: bool) {
        self.faults.tangled = on.then(|| (self.in_use(), TANGLE_SLACK_MM));
    }

    pub fn set_stuck(&mut self, on: bool) {
        self.faults.stuck = on.then(|| self.in_use());
    }

    pub fn set_blunt(&mut self, on: bool) {
        self.faults.blunt = on;
    }

    /// The spool in use ends just before the entry switch.
    pub fn empty_spool(&mut self) {
        let i = self.in_use();
        let end = self.lanes[i].gears + self.cfg.entry_mm + 1.0;
        if let Some(s) = &mut self.lanes[i].strand {
            s.tail = s.tail.min(end);
        }
    }

    /// For the page: where every filament is, and what's worn or wrong.
    pub fn state(&self) -> Value {
        let mm = |v: f64| (v * 100.0).round() / 100.0;
        let lanes: Vec<Value> = self
            .lanes
            .iter()
            .map(|l| {
                let (Some(s), Some(spool)) = (&l.strand, &l.spool) else {
                    return json!({"tip": null, "slipped": mm(l.slipped)});
                };
                json!({
                    "tip": mm(s.tip),
                    "left": s.tail.max(0.0).round() - l.gears.round(),
                    "material": spool.material,
                    "color": spool.color,
                    "slipped": mm(l.slipped),
                })
            })
            .collect();
        json!({
            "lanes": lanes,
            "engaged": self.engaged,
            "buffer": (self.buffer() * 1e4).round() / 1e4,
            "lever": mm(self.blade.pressed),
            "cuts": self.blade.cuts,
            "failed_cuts": self.blade.failed,
            "trouble": self.trouble.as_ref().map(|(t, what)| json!({"t": mm(*t), "what": what})),
        })
    }
}

/// Abramowitz and Stegun's 7.1.26, good to 1.5e-7.
fn erf(x: f64) -> f64 {
    let t = 1.0 / (1.0 + 0.327_591_1 * x.abs());
    let poly = t
        * (0.254_829_592
            + t * (-0.284_496_736 + t * (1.421_413_741 + t * (-1.453_152_027 + t * 1.061_405_429))));
    (1.0 - poly * (-x * x).exp()).copysign(x)
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadingKind {
    /// The changer's buffer: 0 pulled tight, 1 pushed full.
    Buffer,
}
