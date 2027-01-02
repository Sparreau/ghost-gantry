//! What the machine reports: names, frames for the browser, and events.

use crate::beads::Bead;
use crate::slide::Moved;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sim_types::{Id, Ns};
use std::sync::Arc;

/// Time between the positions in a frame's `track`.
pub const TRACK_NS: Ns = 2_000_000;
/// Positions kept if nobody asks: half a second's worth.
const TRACK_KEPT: usize = 250;

/// Something worth telling the user. Each is reported when it starts, not while it lasts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum EventKind {
    /// The toolhead was driven into the end of its travel.
    HitFrame { axis: char },
    /// The nozzle was driven into the bed past the end of Tap's travel.
    HitBed,
    /// A point on the nozzle path, in micrometers, and the deposited bead it met.
    Contact { part: &'static str, bead: u32, xyz_um: [i32; 3] },
    /// The gears are grinding the filament: cold or blocked nozzle, tangled spool, or too much
    /// flow.
    ExtruderSlipping,
    /// The end of the filament has passed the extruder gears.
    FilamentRanOut,
    /// Without its fan the hotend softened filament where it should stay solid.
    HeatCreep,
    /// Steps sent to a motor whose driver is off.
    StepsWhileOff { motor: Id },
    LostSteps { motor: Id },
    /// The toolhead ran into something. The fault `crashed_toolhead`.
    Crashed { axis: char },
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Event {
    pub t: f64,
    #[serde(flatten)]
    pub kind: EventKind,
}

/// Names in id order, for the browser's `hello` message and for wiring up devices.
#[derive(Clone, Debug, Serialize)]
pub struct Names {
    pub motors: Vec<String>,
    pub heaters: Vec<String>,
    pub sensors: Vec<String>,
    pub fans: Vec<String>,
    pub switches: Vec<String>,
}

/// Positions at one moment, and the beads finished by then.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Pose {
    /// True rotor angles in radians, in motor order.
    pub motors: Vec<f64>,
    /// Nozzle tip in mm, with the ringing of the belts.
    pub xyz: [f64; 3],
    /// What the nozzle's Z would read if the whole gantry were level at each corner's height,
    /// with Tap seated: front-left, rear-left, rear-right, front-right.
    pub gantry: [f64; 4],
    /// How far Tap is lifted, in mm.
    pub tap: f64,
    /// Which plate, and how many beads were finished on it.
    pub plate: u32,
    pub beads: usize,
    /// Where the print is, once it has come off the bed.
    pub moved: Option<Moved>,
}

/// Poses `TRACK_NS` apart since they were last taken.
#[derive(Default)]
pub(crate) struct Track(Vec<Pose>);

impl Track {
    pub fn push(&mut self, pose: Pose) {
        if self.0.len() >= 2 * TRACK_KEPT {
            self.0.drain(..TRACK_KEPT);
        }
        self.0.push(pose);
    }

    /// `n` more of the latest pose: nothing moved.
    pub fn repeat(&mut self, pose: Pose, n: u64) {
        for _ in 0..n.min(TRACK_KEPT as u64) {
            self.push(pose.clone());
        }
    }

    pub fn take(&mut self) -> Vec<Pose> {
        let mut track = std::mem::take(&mut self.0);
        let extra = track.len().saturating_sub(TRACK_KEPT);
        track.drain(..extra);
        track
    }
}

/// The filament in the extruder.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Spool {
    pub tool: u8,
    pub material: String,
    /// "#rrggbb"
    pub color: String,
    pub diameter: f64,
    pub length_mm: f64,
}

#[derive(Clone, Debug)]
pub struct Snapshot {
    /// When this was true: the last multiple of `TRACK_NS`, at or before the time asked for.
    pub t: Ns,
    pub pose: Pose,
    /// Every pose since the last snapshot, `TRACK_NS` apart. The last is `pose`. Empty if less
    /// than `TRACK_NS` has passed.
    pub track: Vec<Pose>,
    /// Sensor temperatures without noise, in sensor order.
    pub temps: Vec<f64>,
    /// Power of each heater, 0 to 1.
    pub heaters: Vec<f32>,
    /// Actual speed of each fan, 0 to 1.
    pub fans: Vec<f32>,
    pub bed_surface: f64,
    pub flow_mm3_s: f64,
    pub plate_type: String,
    /// What's loaded, with the length left.
    pub filament: Option<Spool>,
    /// With a filament changer: its lanes, buffer and cutter, as in the protocol.
    pub changer: Option<Value>,
    /// Colors of beads that are neither tool's own, by the number they carry: `{"16": "#..."}`.
    pub mixes: Arc<Value>,
    /// The bead being laid, which isn't counted yet.
    pub open_bead: Option<Bead>,
}

fn round(v: f64, places: i32) -> f64 {
    let k = 10f64.powi(places);
    (v * k).round() / k
}

fn by_name<T: Into<Value>>(names: &[String], values: impl Iterator<Item = T>) -> Value {
    Value::Object(names.iter().cloned().zip(values.map(Into::into)).collect())
}

impl Snapshot {
    /// The machine's fields of the protocol's `frame` message: `t`, `motors`, `xyz`, `gantry`,
    /// `tap`, `temps`, `fans`, `beads`, `plate`, `moved` and `track`. The rest aren't physics: `targets`
    /// and `print` come from Klipper, `leds` and `displays` from the devices.
    pub fn frame(&self, names: &Names, track: bool) -> Map<String, Value> {
        let mm = |v: f64| round(v, 4);
        let angle = |v: f64| round(v, 4);
        let p = &self.pose;
        let mut f = Map::new();
        f.insert("t".into(), json!(round(self.t as f64 * 1e-9, 6)));
        f.insert("motors".into(), by_name(&names.motors, p.motors.iter().map(|v| angle(*v))));
        f.insert("xyz".into(), json!(p.xyz.map(mm)));
        f.insert("gantry".into(), json!(p.gantry.map(mm)));
        f.insert("tap".into(), json!(mm(p.tap)));
        f.insert("temps".into(), by_name(&names.sensors, self.temps.iter().map(|v| round(*v, 2))));
        let fans = self.fans.iter().map(|v| round(*v as f64, 3));
        f.insert("fans".into(), by_name(&names.fans, fans));
        f.insert("beads".into(), json!(p.beads));
        f.insert("plate".into(), json!(p.plate));
        if let Some(m) = &p.moved {
            let (x, y, turn) = (mm(m.x), mm(m.y), round(m.turn, 6));
            f.insert("moved".into(), json!({"from": m.from, "x": x, "y": y, "turn": turn}));
        }
        if let Some(changer) = &self.changer {
            f.insert("changer".into(), changer.clone());
            f.insert("mixes".into(), (*self.mixes).clone());
        }
        if track && !self.track.is_empty() {
            let all = &self.track;
            let list = |i: usize| json!(all.iter().map(|p| angle(p.motors[i])).collect::<Vec<_>>());
            let track = json!({
                "dt": TRACK_NS as f64 * 1e-9,
                "motors": by_name(&names.motors, (0..names.motors.len()).map(list)),
                "xyz": all.iter().map(|p| p.xyz.map(mm)).collect::<Vec<_>>(),
                "gantry": all.iter().map(|p| p.gantry.map(mm)).collect::<Vec<_>>(),
                "tap": all.iter().map(|p| mm(p.tap)).collect::<Vec<_>>(),
            });
            f.insert("track".into(), track);
        }
        f
    }
}
