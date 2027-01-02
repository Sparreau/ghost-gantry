//! The physical machine: where everything is, how hot it is and what plastic has been laid.
//! Motor steps, heater power and fan speeds go in; positions, temperatures, switches and beads
//! come out. See the README for the model and where its numbers come from.

mod beads;
mod bed;
mod changer;
mod color;
mod collision;
pub mod config;
mod filament;
mod hands;
mod heat;
mod motion;
mod parts;
mod plastic;
mod quick;
mod slide;
mod soft;
mod state;

pub use beads::{kind, section_mm2, Bead, BeadReader, BeadSnapshot, BEAD_BYTES};
pub use config::{material, ConfigError, Drives, FanCools, Heats, MachineConfig};
pub use hands::{Fault, FaultState, FAULTS};
pub use heat::Energy;
pub use parts::{Parts, Setting, Swapped};
pub use plastic::Plastic;
pub use slide::Moved;
pub use state::{Event, EventKind, Names, Pose, Snapshot, Spool, TRACK_NS};

use bed::{Bed, HeightMap};
use changer::{Changer, ReadingKind};
use color::{Palette, Washout};
use config::{Axis, Place, SwitchKind};
use filament::Filament;
use heat::Heat;
use motion::{corexy, gantry_height, nozzle, settle_corners, Drive, Motor, Nozzle, Spring};
use plastic::{Flow, Layers};
use soft::Soft;
use state::Track;
use serde_json::{json, Value};
use sim_types::{Id, Ns, World, READINGS};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// Springs, flow and beads advance in ticks this long. Steps, switches and the exact position
/// don't wait for them.
const TICK_NS: Ns = 100_000;
const DT: f64 = TICK_NS as f64 * 1e-9;
const TICKS_PER_HEAT_STEP: u32 = 100;
/// Quiet for this long and ticks are skipped until something happens.
const QUIET_NS: Ns = 300_000_000;
const GRAVITY: f64 = 9.80665;
/// Motor load is averaged over about this long, as a driver's own reading is.
const LOAD_TAU_S: f64 = 0.004;
/// After losing its place a rotor needs a moment before it can lose it again.
const SLIP_NS: Ns = 2_000_000;
const MAX_EVENTS: usize = 1000;
/// `crashed_toolhead` waits for a move this fast, in mm/s. Then something holds the toolhead until
/// its motors have jumped back this often: between the two, and another number each time.
const CRASH_MM_S: f64 = 60.0;
const CRASH_JUMPS: [f64; 2] = [2.0, 6.0];

/// Above this, filament softens in the heat break and jams.
const CREEP_C: f64 = 100.0;

/// Klipper turns a driver on at a move's start, but the input shaper and pressure advance spread
/// the first steps to a few ms before it. A real driver drops those few microsteps too. Only one
/// that stays off is worth reporting.
const LATE_ENABLE_NS: Ns = 50_000_000;

pub struct Machine {
    cfg: MachineConfig,
    motors: Vec<Motor>,
    drive: Drive,
    bed: Bed,
    heat: Heat,
    filament: Filament,
    changer: Option<Changer>,
    /// Which motor drives each of the changer's lanes.
    lane_motors: Vec<usize>,
    colors: Colors,
    layers: Layers,
    spring: [Spring; 2],
    /// Force on the toolhead from its motors along X and Y, smoothed, in newtons.
    force: [f64; 2],
    manual: Vec<bool>,
    /// What was last pushed into the extruder. Its length is as it was then.
    spool: Spool,
    plate_type: String,
    faults: Vec<Fault>,

    /// When the next tick is due. Everything before it has happened.
    next_tick: Ns,
    ticks_to_heat: u32,
    last_step: Ns,
    fed: f64,
    flowed: f64,

    track: Track,
    latest: Pose,
    events: Vec<Event>,
    at_frame: [bool; 2],
    at_bed: bool,
    touching: bool,
    touches: u64,
    touched_at: Option<[f64; 2]>,
    /// How far this touch's trigger point is from the usual one.
    touch_error: f64,
    slipped_at: Option<u64>,
    /// What the toolhead has run into, and how often it ever has.
    snag: Option<Snag>,
    crashes: u64,
    /// Whether the toolhead board's cable is broken, for whoever carries its messages.
    can_cable: Option<Arc<AtomicBool>>,
}

/// Something that holds the toolhead back on one axis, until it gives way.
struct Snag {
    axis: usize,
    forward: bool,
    at: f64,
    /// Times that the motors still jump back.
    jumps: u32,
}

/// The color of what leaves the nozzle. Only a changer makes it anything but the tool's own.
struct Colors {
    washout: Washout,
    palette: Palette,
    /// The number beads get now, and how far that is from the color meant.
    number: u8,
    off: f64,
    /// For the frame. Made again only when there's a new color.
    listed: Arc<Value>,
    /// Plastic since the latest change of tool, and how much of it came out off color.
    tool: Option<u8>,
    since_mm3: f64,
    dirty_mm3: f64,
}

impl Machine {
    pub fn new(cfg: MachineConfig) -> Result<Self, ConfigError> {
        cfg.check()?;
        let drive = Drive::new(&cfg.motors);
        let mut motors: Vec<Motor> = cfg.motors.iter().cloned().map(Motor::new).collect();
        let [x, y] = cfg.gantry.start_xy;
        motors[drive.a].start_mm = x + y;
        motors[drive.b].start_mm = x - y;
        for (m, h) in drive.z.iter().zip(cfg.gantry.start_heights) {
            motors[*m].start_mm = h;
        }
        let bed = Bed::new(cfg.bed.clone());
        let h = settle_corners(cfg.gantry.start_heights, cfg.gantry.twist_follow);
        let free_z = gantry_height(&cfg.gantry, h, x, y);
        let start = [x, y, nozzle(free_z, x, y, &bed, &cfg.tap, &cfg.frame).z];
        let mut heat = Heat::new(
            cfg.heat.clone(),
            cfg.heaters.clone(),
            cfg.sensors.clone(),
            cfg.fans.clone(),
            cfg.seed,
        );
        heat.filament_j_mm3_k = cfg.filament.heat_j_mm3_k;
        let f = &cfg.filament;
        let spool = Spool {
            tool: f.tool,
            material: f.material.clone(),
            color: f.color.clone(),
            diameter: f.diameter_mm,
            length_mm: f.length_mm,
        };
        let material = config::material(&f.material).expect("checked: a known material");
        let stuff = hands::stuff(f.tool, f.diameter_mm, material);
        let mut filament = Filament::new(f.clone(), stuff, DT);
        filament.set_temperature(heat.nozzle_c());
        let changer = cfg.changer.clone().map(|c| Changer::new(c, f.gears_mm));
        let washout = cfg.changer.as_ref().map(|c| c.washout.clone()).unwrap_or_default();
        let mut palette = Palette::default();
        for s in changer.iter().flat_map(|c| c.spools()) {
            palette.set_tool(s.tool, color::parse_hex(&s.color).expect("checked: a color"));
        }
        let colors = Colors {
            washout: Washout::new(&washout, f.tool),
            palette,
            number: f.tool,
            off: 0.0,
            listed: Arc::new(json!({})),
            tool: None,
            since_mm3: 0.0,
            dirty_mm3: 0.0,
        };
        let lane_motors = cfg.changer.iter().flat_map(|c| &c.lanes).map(|l| {
            cfg.motors.iter().position(|m| m.name == l.motor).expect("checked: it has a motor")
        });
        let map = HeightMap::new(&cfg.bed, cfg.beads.map_cell_mm);
        let soft = (!cfg.perfect).then(|| Soft::new(cfg.soft.clone(), f.viscosity_c));
        let mut machine = Self {
            spring: [
                Spring::new(&cfg.resonance, 0, x, DT),
                Spring::new(&cfg.resonance, 1, y, DT),
            ],
            layers: Layers::new(cfg.beads.clone(), map, start, soft, cfg.seed),
            manual: vec![false; cfg.switches.len()],
            motors,
            drive,
            bed,
            heat,
            filament,
            lane_motors: lane_motors.collect(),
            changer,
            colors,
            force: [0.0; 2],
            next_tick: TICK_NS,
            ticks_to_heat: TICKS_PER_HEAT_STEP,
            last_step: 0,
            fed: 0.0,
            flowed: 0.0,
            events: Vec::new(),
            at_frame: [false; 2],
            at_bed: false,
            touching: false,
            touches: 0,
            touched_at: None,
            touch_error: 0.0,
            slipped_at: None,
            snag: None,
            crashes: 0,
            can_cable: None,
            spool,
            plate_type: cfg.bed.plate_type.clone(),
            faults: Vec::new(),
            track: Track::default(),
            latest: Pose::default(),
            cfg,
        };
        machine.set_air();
        let spot = machine.nozzle_at(0);
        machine.latest = machine.pose(0, spot);
        machine.track.push(machine.latest.clone());
        Ok(machine)
    }

    pub fn from_build_file(text: &str) -> Result<Self, ConfigError> {
        Self::new(MachineConfig::from_build_file(text)?)
    }

    pub fn config(&self) -> &MachineConfig {
        &self.cfg
    }

    pub fn names(&self) -> Names {
        let c = &self.cfg;
        Names {
            motors: c.motors.iter().map(|m| m.name.clone()).collect(),
            heaters: c.heaters.iter().map(|m| m.name.clone()).collect(),
            sensors: c.sensors.iter().map(|m| m.name.clone()).collect(),
            fans: c.fans.iter().map(|m| m.name.clone()).collect(),
            switches: c.switches.iter().map(|m| m.name.clone()).collect(),
        }
    }

    pub fn motor_id(&self, name: &str) -> Option<Id> {
        self.cfg.motors.iter().position(|m| m.name == name).map(|i| i as Id)
    }
    pub fn heater_id(&self, name: &str) -> Option<Id> {
        self.cfg.heaters.iter().position(|m| m.name == name).map(|i| i as Id)
    }
    pub fn sensor_id(&self, name: &str) -> Option<Id> {
        self.cfg.sensors.iter().position(|m| m.name == name).map(|i| i as Id)
    }
    pub fn fan_id(&self, name: &str) -> Option<Id> {
        self.cfg.fans.iter().position(|m| m.name == name).map(|i| i as Id)
    }
    pub fn switch_id(&self, name: &str) -> Option<Id> {
        self.cfg.switches.iter().position(|m| m.name == name).map(|i| i as Id)
    }

    // ---- Looking ----

    /// Everything the browser draws, and what happened since the last call. Positions are kept
    /// every 2 ms, so the snapshot is for the last multiple of that: see `Snapshot::t`.
    pub fn snapshot(&mut self, t: Ns) -> Snapshot {
        self.advance(t);
        self.heat.advance(t);
        let place = |s: &config::SensorConfig| self.heat.at(s.at) + s.offset_c;
        let left = self.filament.remaining_mm();
        let filament = match &self.changer {
            Some(c) => c.spool(),
            None if self.filament.is_loaded() => {
                Some(Spool { length_mm: left, ..self.spool.clone() })
            }
            None => None,
        };
        Snapshot {
            t: t - t % TRACK_NS,
            pose: self.latest.clone(),
            track: self.track.take(),
            temps: self.cfg.sensors.iter().map(place).collect(),
            heaters: (0..self.cfg.heaters.len()).map(|i| self.heat.duty(i)).collect(),
            fans: (0..self.cfg.fans.len()).map(|i| self.heat.fan_speed(i)).collect(),
            bed_surface: self.heat.at(Place::BedSurface),
            flow_mm3_s: self.heat.flow_mm3_s,
            plate_type: self.plate_type.clone(),
            filament,
            changer: self.changer.as_ref().map(|c| self.changer_state(c)),
            mixes: self.colors.listed.clone(),
            open_bead: self.layers.open_bead(),
        }
    }

    fn changer_state(&self, c: &Changer) -> Value {
        let mut state = c.state();
        let mm3 = |v: f64| (v * 10.0).round() / 10.0;
        state["since_change_mm3"] = json!(mm3(self.colors.since_mm3));
        state["off_color_mm3"] = json!(mm3(self.colors.dirty_mm3));
        state["off_color"] = json!(mm3(self.colors.off));
        state
    }

    fn pose(&self, t: Ns, spot: Nozzle) -> Pose {
        Pose {
            motors: self.motors.iter().map(|m| m.radians_at(t)).collect(),
            xyz: [self.spring[0].x, self.spring[1].x, spot.z],
            gantry: self.free_z(t),
            tap: spot.lift,
            plate: self.layers.plate(),
            beads: self.layers.count(),
            moved: self.layers.moved(),
        }
    }

    /// Exact nozzle position from the steps alone, without ringing. What homing measures.
    pub fn exact_xyz(&mut self, t: Ns) -> [f64; 3] {
        self.advance(t);
        let [x, y] = self.exact_xy(t);
        [x, y, self.nozzle_at(t).z]
    }

    /// For other threads: beads laid so far, at any time.
    pub fn beads(&self) -> BeadReader {
        self.layers.reader()
    }

    /// Says what a bead on this plate is part of: only the slicer knows. See `BeadStore::set_kind`.
    pub fn set_bead_kind(&mut self, i: usize, kind: u8) {
        self.layers.set_kind(i, kind)
    }

    /// A recent bead as the G-code asked for it, before it sagged.
    pub fn bead_as_asked(&self, i: usize, bead: Bead) -> Bead {
        self.layers.as_asked(i, bead)
    }

    pub fn plastic(&self) -> Plastic {
        self.layers.total()
    }

    pub fn energy(&mut self, t: Ns) -> Energy {
        self.advance(t);
        self.heat.advance(t);
        self.heat.energy()
    }

    /// What has happened since the last call.
    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    /// Full steps a motor has lost to overload.
    pub fn lost_steps(&self, motor: Id) -> i64 {
        self.motors.get(motor as usize).map_or(0, |m| m.lost_steps)
    }

    /// Works out the ringing again, after the toolhead's weight has changed.
    fn respring(&mut self) {
        let loose = self.has_fault(Fault::LooseBelt);
        for (axis, spring) in self.spring.iter_mut().enumerate() {
            *spring = Spring::new(&self.cfg.resonance, axis, spring.x, DT);
            spring.set_loose(loose);
        }
    }

    // ---- Positions ----

    /// Where the motors have put the toolhead, before the frame and what's in its way have a say.
    fn asked_xy(&self, t: Ns) -> [f64; 2] {
        corexy(self.motors[self.drive.a].mm_at(t), self.motors[self.drive.b].mm_at(t))
    }

    fn within_frame(&self, [x, y]: [f64; 2]) -> [f64; 2] {
        let f = &self.cfg.frame;
        [x.clamp(f.x[0], f.x[1]), y.clamp(f.y[0], f.y[1])]
    }

    /// Where it can get to.
    fn within_reach(&self, asked: [f64; 2]) -> [f64; 2] {
        let mut p = self.within_frame(asked);
        if let Some(s) = &self.snag {
            let v = &mut p[s.axis];
            *v = if s.forward { v.min(s.at) } else { v.max(s.at) };
        }
        p
    }

    fn exact_xy(&self, t: Ns) -> [f64; 2] {
        self.within_reach(self.asked_xy(t))
    }

    fn free_z(&self, t: Ns) -> [f64; 4] {
        settle_corners(
            self.drive.z.map(|m| self.motors[m].mm_at(t)),
            self.cfg.gantry.twist_follow,
        )
    }

    fn nozzle_at(&self, t: Ns) -> Nozzle {
        let [x, y] = self.exact_xy(t);
        let free_z = gantry_height(&self.cfg.gantry, self.free_z(t), x, y);
        nozzle(free_z, x, y, &self.bed, &self.cfg.tap, &self.cfg.frame)
    }

    // ---- Time ----

    #[inline]
    fn advance(&mut self, t: Ns) {
        if t >= self.next_tick {
            self.run_ticks(t);
        }
    }

    fn since_tick(&self, t: Ns) -> f64 {
        // Slightly negative if a board asks about a moment just before the latest tick.
        ((t + TICK_NS) as i64 - self.next_tick as i64) as f64 * 1e-9
    }

    #[inline(never)]
    fn run_ticks(&mut self, t: Ns) {
        while self.next_tick <= t {
            if self.next_tick > self.last_step + QUIET_NS && self.is_quiet() {
                self.spring.iter_mut().for_each(Spring::rest);
                self.layers.rest(&self.bed);
                self.force = [0.0; 2];
                self.heat.flow_mm3_s = 0.0;
                self.heat.advance(t);
                self.after_heat_step(t);
                self.ticks_to_heat = TICKS_PER_HEAT_STEP;
                self.flowed = 0.0;
                let from = self.next_tick - TICK_NS;
                self.next_tick = t - t % TICK_NS + TICK_NS;
                let poses = t / TRACK_NS - from / TRACK_NS;
                if poses > 0 {
                    self.latest = self.pose(t, self.nozzle_at(t));
                    self.track.repeat(self.latest.clone(), poses);
                }
                return;
            }
            self.tick();
        }
    }

    fn is_quiet(&self) -> bool {
        self.spring.iter().all(Spring::is_still) && self.filament.is_settled()
    }

    fn tick(&mut self) {
        let now = self.next_tick;
        self.next_tick += TICK_NS;

        let asked = corexy(self.motors[self.drive.a].mm(), self.motors[self.drive.b].mm());
        if self.snag.is_none() && self.has_fault(Fault::CrashedToolhead) {
            self.crash(now, asked);
        }
        let (in_frame, belt) = (self.within_frame(asked), self.within_reach(asked));
        for i in 0..2 {
            let s = &mut self.spring[i];
            s.tick(belt[i], DT);
            let over = asked[i] - belt[i];
            let rub = self.cfg.resonance.friction_n[i] * (s.v / 5.0).clamp(-1.0, 1.0);
            let lever = match &mut self.changer {
                Some(c) if i == 0 => c.press(now as f64 * 1e-9, s.x, &mut self.filament),
                _ => 0.0,
            };
            let push = s.mass_kg * s.a * 1e-3 + rub + s.stiffness_n_mm() * over - lever;
            self.force[i] += (push - self.force[i]) * (DT / LOAD_TAU_S);
            let hit = in_frame[i] != asked[i];
            if hit && !self.at_frame[i] {
                self.report(now, EventKind::HitFrame { axis: ['x', 'y'][i] });
            }
            self.at_frame[i] = hit;
        }

        let (x, y) = (self.spring[0].x, self.spring[1].x);
        let corners = settle_corners(
            self.drive.z.map(|m| self.motors[m].mm()),
            self.cfg.gantry.twist_follow,
        );
        let free_z = gantry_height(&self.cfg.gantry, corners, x, y);
        let spot = nozzle(free_z, x, y, &self.bed, &self.cfg.tap, &self.cfg.frame);
        if spot.crush > 0.0 && !self.at_bed {
            self.report(now, EventKind::HitBed);
        }
        self.at_bed = spot.crush > 0.0;
        if spot.lift > 0.0 && !self.touching {
            self.new_touch([x, y]);
        }
        self.touching = spot.lift > 0.0;

        let fed = self.drive.extruder.map_or(0.0, |e| self.motors[e].mm());
        let (had, slipped) = (self.filament.is_loaded(), self.filament.slipped_mm);
        let turned = fed - self.fed;
        let area = self.filament.at_nozzle().area_mm2;
        let out = area
            * match &mut self.changer {
                Some(c) => {
                    let (motors, lanes) = (&self.motors, &self.lane_motors);
                    let lane = |i: usize| motors[lanes[i]].mm();
                    c.tick(now as f64 * 1e-9, lane, turned, &mut self.filament)
                }
                None => self.filament.tick(turned),
            };
        self.fed = fed;
        self.flowed += out;
        let ran_out = match &mut self.changer {
            Some(c) => c.take_ran_out(),
            None => had && !self.filament.is_loaded(),
        };
        if ran_out {
            self.report(now, EventKind::FilamentRanOut);
        }
        if self.filament.slipped_mm > slipped {
            // Said once, and again only after a second without: a tangled spool slips on and off.
            if self.slipped_at.is_none_or(|t| now - t > 1_000_000_000) {
                self.report(now, EventKind::ExtruderSlipping);
            }
            self.slipped_at = Some(now);
        }
        let tool = if self.changer.is_some() {
            self.mix_colors(out)
        } else {
            self.filament.at_nozzle().tool
        };
        let flow = Flow {
            mm3: out,
            gap_mm3: self.filament.gap_mm() * area,
            temp_c: self.heat.nozzle_c(),
            tool,
        };
        self.layers.tick([x, y, spot.z], flow, DT, &self.bed);
        if let Some(event) = self.layers.contacts.event.take() {
            self.report(now, event);
        }

        if self.snag.is_some() {
            self.struggle(now, asked);
        } else if self.cfg.torque.skip_steps {
            self.slip(now, spot.crush, |_| true);
        }

        self.ticks_to_heat -= 1;
        if self.ticks_to_heat == 0 {
            self.ticks_to_heat = TICKS_PER_HEAT_STEP;
            self.heat.flow_mm3_s = self.flowed / (TICKS_PER_HEAT_STEP as f64 * DT);
            self.flowed = 0.0;
            self.heat.advance(now);
            self.after_heat_step(now);
        }
        if now.is_multiple_of(TRACK_NS) {
            self.latest = self.pose(now, spot);
            self.track.push(self.latest.clone());
        }
    }

    /// Works out the color of `out` mm^3 and returns the number its bead gets.
    fn mix_colors(&mut self, out: f64) -> u8 {
        let c = &mut self.colors;
        let filament = &self.filament;
        let meant = if filament.is_loaded() { filament.tool() } else { filament.at_nozzle().tool };
        if out <= 0.0 {
            return c.number;
        }
        if c.tool != Some(meant) {
            c.tool = Some(meant);
            (c.since_mm3, c.dirty_mm3) = (0.0, 0.0);
        }
        let ahead = |mm3: f64| filament.stuff_at(mm3).tool;
        if let Some(mix) = c.washout.flow(out, filament.at_nozzle().tool, ahead) {
            let known = c.palette.len();
            (c.number, c.off) = c.palette.number(meant, &mix);
            if c.palette.len() != known {
                let named = c.palette.mixes().map(|(n, hex)| (n.to_string(), hex.into()));
                c.listed = Arc::new(Value::Object(named.collect()));
            }
        }
        c.since_mm3 += out;
        if c.off > color::CLEAN {
            c.dirty_mm3 = c.since_mm3;
        }
        c.number
    }

    fn new_touch(&mut self, at: [f64; 2]) {
        const NEW_SPOT_MM: f64 = 5.0;
        let tap = &self.cfg.tap;
        let near = |[x, y]: [f64; 2]| (at[0] - x).hypot(at[1] - y) < NEW_SPOT_MM;
        let first = !self.touched_at.is_some_and(near);
        self.touches += 1;
        let key = |of: u64| self.cfg.seed ^ (0xff << 56) ^ (of << 48) ^ self.touches;
        let stray = heat::unit(key(1)) < tap.stray_share;
        let spread = if stray { tap.stray_spread_mm } else { tap.touch_spread_mm };
        self.touch_error = spread * heat::gaussian(key(0));
        if first {
            self.touch_error +=
                tap.first_touch_mm + tap.first_touch_spread_mm * heat::gaussian(key(2));
        }
        self.touched_at = Some(at);
    }

    fn after_heat_step(&mut self, now: Ns) {
        let creeping = self.heat.at(Place::Toolhead) > CREEP_C;
        if creeping && !self.filament.jammed && self.filament.is_loaded() {
            self.report(now, EventKind::HeatCreep);
        }
        self.filament.jammed = creeping;
        self.filament.set_temperature(self.heat.nozzle_c());
        self.set_air();
    }

    fn set_air(&mut self) {
        let (nozzle, chamber) = (self.heat.nozzle_c(), self.heat.at(Place::Chamber));
        self.layers.set_air(self.filament.thick(), nozzle, self.heat.part_fan(), chamber);
    }

    fn report(&mut self, t: Ns, kind: EventKind) {
        if self.events.len() < MAX_EVENTS {
            self.events.push(Event { t: t as f64 * 1e-9, kind });
        }
    }

    // ---- Torque ----

    /// Torque on a motor, in N m. Positive resists turning forward.
    fn torque(&self, motor: usize, crush: f64) -> f64 {
        let m = &self.motors[motor];
        let arm = m.mm_per_turn() * 1e-3 / std::f64::consts::TAU;
        let [fx, fy] = self.force;
        let newtons = match m.cfg.drives {
            // Work done by the belts equals work done on the toolhead.
            Drives::A => 0.5 * (fx + fy),
            Drives::B => 0.5 * (fx - fy),
            Drives::Extruder | Drives::Lane => 0.0,
            _ => {
                let weight = self.cfg.gantry.mass_kg * GRAVITY;
                (weight - self.cfg.torque.z_stiffness_n_mm * crush) / 4.0
            }
        };
        newtons * arm
    }

    /// Torque the motor can give at its current and present speed.
    fn torque_limit(&self, motor: usize) -> f64 {
        let m = &self.motors[motor];
        let c = &self.cfg.torque;
        let turns_s = match m.cfg.drives {
            Drives::A => (self.spring[0].v + self.spring[1].v).abs() / m.mm_per_turn(),
            Drives::B => (self.spring[0].v - self.spring[1].v).abs() / m.mm_per_turn(),
            _ => 0.0,
        };
        let full = c.holding_nm * (m.amps as f64 / c.rated_amps).min(1.0);
        full * (c.corner_rps / turns_s.max(c.corner_rps))
    }

    /// Overloaded motors jump back. Returns whether any did.
    fn slip(&mut self, now: Ns, crush: f64, which: impl Fn(Drives) -> bool) -> bool {
        let mut any = false;
        for i in 0..self.motors.len() {
            let m = &self.motors[i];
            let feeds = matches!(m.cfg.drives, Drives::Extruder | Drives::Lane);
            if !m.enabled || now < m.no_slip_before || feeds || !which(m.cfg.drives) {
                continue;
            }
            let torque = self.torque(i, crush);
            if torque.abs() <= self.torque_limit(i) {
                continue;
            }
            let first = self.motors[i].lost_steps == 0;
            self.motors[i].slip(torque > 0.0);
            self.motors[i].no_slip_before = now + SLIP_NS;
            any = true;
            if first {
                self.report(now, EventKind::LostSteps { motor: i as Id });
            }
        }
        any
    }

    // ---- Crash ----

    /// If the toolhead is moving fast enough, it runs into something here.
    fn crash(&mut self, now: Ns, at: [f64; 2]) {
        let v = [self.spring[0].v, self.spring[1].v];
        if v[0].hypot(v[1]) < CRASH_MM_S {
            return;
        }
        let axis = (v[1].abs() > v[0].abs()) as usize;
        self.crashes += 1;
        let [least, most] = CRASH_JUMPS;
        let middle = 0.5 * (least + most);
        let jumps = middle + heat::gaussian(self.cfg.seed ^ (0xfe << 56) ^ self.crashes);
        let jumps = jumps.round().clamp(least, most) as u32;
        self.snag = Some(Snag { axis, forward: v[axis] > 0.0, at: at[axis], jumps });
        self.report(now, EventKind::Crashed { axis: ['x', 'y'][axis] });
    }

    /// The toolhead is held. Its motors push until they jump back, and in the end it breaks free.
    /// Only here do they lose steps by default: the push is far beyond what any motor holds, so it
    /// doesn't matter that `Torque`'s numbers are guesses.
    fn struggle(&mut self, now: Ns, asked: [f64; 2]) {
        let jumped = self.slip(now, 0.0, |d| matches!(d, Drives::A | Drives::B));
        let Some(s) = &mut self.snag else { return };
        s.jumps -= jumped as u32;
        if s.jumps == 0 {
            self.snag = None;
            self.faults.retain(|f| *f != Fault::CrashedToolhead);
        } else if (asked[s.axis] < s.at) == s.forward && asked[s.axis] != s.at {
            // It went back the way it came. The fault waits for the next fast move.
            self.snag = None;
        }
    }
}

impl World for Machine {
    #[inline]
    fn step(&mut self, t: Ns, motor: Id, forward: bool, microsteps: u16) {
        self.advance(t);
        let Some(m) = self.motors.get_mut(motor as usize) else {
            return;
        };
        if !m.enabled {
            let since = *m.ignoring_since.get_or_insert(t);
            if t - since > LATE_ENABLE_NS && !m.ignoring_told {
                m.ignoring_told = true;
                self.report(t, EventKind::StepsWhileOff { motor });
            }
            return;
        }
        m.step(t, forward, microsteps);
        self.last_step = self.last_step.max(t);
    }

    fn motor_power(&mut self, t: Ns, motor: Id, enabled: bool, amps: f32) {
        self.advance(t);
        if let Some(m) = self.motors.get_mut(motor as usize) {
            m.enabled = enabled;
            m.amps = amps;
            (m.ignoring_since, m.ignoring_told) = (None, false);
        }
    }

    fn heater(&mut self, t: Ns, heater: Id, duty: f32) {
        self.advance(t);
        self.heat.set_heater(t, heater as usize, duty);
    }

    fn fan(&mut self, t: Ns, fan: Id, duty: f32) {
        self.advance(t);
        self.heat.set_fan(t, fan as usize, duty);
    }

    fn fan_rps(&mut self, t: Ns, fan: Id) -> f32 {
        self.advance(t);
        self.heat.advance(t);
        self.heat.fan_rps(fan as usize)
    }

    fn temperature(&mut self, t: Ns, sensor: Id) -> f32 {
        if sensor >= READINGS {
            return self.reading(t, sensor - READINGS);
        }
        self.advance(t);
        self.heat.advance(t);
        self.heat.sensor(t, sensor as usize)
    }

    fn reading(&mut self, t: Ns, reading: Id) -> f32 {
        self.advance(t);
        match (self.cfg.readings.get(reading as usize).map(|r| r.kind), &self.changer) {
            (Some(ReadingKind::Buffer), Some(c)) => c.buffer() as f32,
            _ => 0.0,
        }
    }

    fn switch(&mut self, t: Ns, switch: Id) -> bool {
        self.advance(t);
        let Some(s) = self.cfg.switches.get(switch as usize) else {
            return false;
        };
        let along = |axis: Axis| self.exact_xy(t)[(axis == Axis::Y) as usize];
        match s.kind {
            SwitchKind::AxisMax { axis, at } => along(axis) >= at - 1e-9,
            SwitchKind::AxisMin { axis, at } => along(axis) <= at + 1e-9,
            SwitchKind::Tap => {
                !self.has_fault(Fault::TapStuck)
                    && self.nozzle_at(t).lift
                        >= self.cfg.tap.trigger_mm + self.touch_error - 1e-9
            }
            SwitchKind::Filament { above_nozzle_mm } => self.filament.covers(above_nozzle_mm),
            SwitchKind::LaneEntry { lane } => {
                self.changer.as_ref().is_some_and(|c| c.at_entry(lane))
            }
            SwitchKind::LaneExit { lane } => self.changer.as_ref().is_some_and(|c| c.at_exit(lane)),
            SwitchKind::Manual => self.manual[switch as usize],
        }
    }

    /// What an accelerometer on the toolhead feels, so +9.8 on Z at rest.
    fn accel(&mut self, t: Ns) -> [f32; 3] {
        self.advance(t);
        let ahead = self.since_tick(t);
        let [x, y] = self.exact_xy(t);
        [
            (self.spring[0].accel(x, ahead) * 1e-3) as f32,
            (self.spring[1].accel(y, ahead) * 1e-3) as f32,
            GRAVITY as f32,
        ]
    }

    fn motor_load(&mut self, t: Ns, motor: Id) -> f32 {
        self.advance(t);
        let i = motor as usize;
        let Some(m) = self.motors.get(i) else {
            return 0.0;
        };
        if !m.enabled {
            return 0.0;
        }
        if m.cfg.drives == Drives::Extruder {
            return self.filament.load() as f32;
        }
        if m.cfg.drives == Drives::Lane {
            return self.changer.as_ref().map_or(0.0, |c| c.buffer() as f32);
        }
        let crush = self.nozzle_at(t).crush;
        (self.torque(i, crush).abs() / self.torque_limit(i).max(1e-6)).min(1.0) as f32
    }
}
