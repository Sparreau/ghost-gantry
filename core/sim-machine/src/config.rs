//! The `[machine]` section of a printer's build file. Every number has a default, so a file only
//! names what differs. The README says where each default comes from.

use crate::changer::{ChangerConfig, ReadingKind};
use serde::Deserialize;

#[derive(Debug)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[machine]: {}", self.0)
    }
}
impl std::error::Error for ConfigError {}

pub(crate) fn err<T>(msg: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError(msg.into()))
}

/// Ids in the `World` trait are positions in the `motors`, `heaters`, `sensors`, `fans` and
/// `switches` lists.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MachineConfig {
    /// Seed for sensor noise.
    pub seed: u64,
    /// Plastic does only what it's told: it doesn't seep or sag. For tests that need exact beads.
    pub perfect: bool,
    pub frame: Frame,
    pub gantry: Gantry,
    pub bed: BedConfig,
    pub tap: Tap,
    pub resonance: Resonance,
    pub torque: Torque,
    pub heat: HeatConfig,
    pub filament: FilamentConfig,
    pub soft: SoftConfig,
    pub beads: BeadConfig,
    pub motors: Vec<MotorConfig>,
    pub heaters: Vec<HeaterConfig>,
    pub sensors: Vec<SensorConfig>,
    pub fans: Vec<FanConfig>,
    pub switches: Vec<SwitchConfig>,
    /// A filament changer feeds the extruder. Then `filament` only describes the plastic.
    pub changer: Option<ChangerConfig>,
    pub readings: Vec<ReadingConfig>,
}

/// Something a device measures that isn't a temperature. `World::reading` takes its number.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadingConfig {
    pub name: String,
    pub kind: ReadingKind,
}

/// Hard stops, as nozzle positions in mm.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Frame {
    pub x: [f64; 2],
    pub y: [f64; 2],
    pub z_top: f64,
}
impl Default for Frame {
    fn default() -> Self {
        Self { x: [-3.0, 330.0], y: [-3.0, 338.0], z_top: 300.0 }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Gantry {
    /// Where the Z belts hold the gantry, as nozzle positions: front-left, then rear-right.
    pub corners: [[f64; 2]; 2],
    /// Nozzle height above the bed at each corner at time zero: front-left, rear-left,
    /// rear-right, front-right (the order of `stepper_z`, `z1`, `z2`, `z3`).
    pub start_heights: [f64; 4],
    pub start_xy: [f64; 2],
    /// How much of a twist between the corners the gantry follows, 0 (rigid) to 1 (limp). The
    /// belts stretch to take up the rest.
    pub twist_follow: f64,
    /// Everything the four Z belts lift.
    pub mass_kg: f64,
}
impl Default for Gantry {
    fn default() -> Self {
        Self {
            corners: [[-60.0, -10.0], [390.0, 400.0]],
            start_heights: [20.0; 4],
            start_xy: [165.0, 165.0],
            twist_follow: 0.91,
            mass_kg: 4.5,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BedConfig {
    /// Edges of the plate.
    pub min: [f64; 2],
    pub max: [f64; 2],
    /// Print sheet on it at the start. One of `PLATES`.
    pub plate_type: String,
    /// Height of the edges' midpoints over the center, as a smooth bowl. Negative for a dome.
    pub bowl_mm: f64,
    /// Measured heights, as Klipper saves them in `[bed_mesh]`.
    pub mesh: Option<BedMesh>,
}
impl Default for BedConfig {
    fn default() -> Self {
        Self {
            // The plate of a 330 mm machine, as in catalog/voron24-330.
            min: [0.0, 0.0],
            max: [334.0, 334.0],
            plate_type: "textured_pei".into(),
            bowl_mm: 0.0,
            mesh: None,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BedMesh {
    pub min: [f64; 2],
    pub max: [f64; 2],
    /// Rows run from the front to the back; each row from left to right.
    pub points: Vec<Vec<f64>>,
    #[serde(default = "one")]
    pub scale: f64,
}
fn one() -> f64 {
    1.0
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Tap {
    /// It's a Tap, whose carriage can jam. False for a plain switch at the nozzle's tip.
    pub carriage: bool,
    /// Lift at which the sensor triggers.
    pub trigger_mm: f64,
    /// Noise of an ordinary touch, one standard deviation. 0 repeats exactly.
    pub touch_spread_mm: f64,
    /// Share of touches that go astray, 0 to 1, and their noise in place of the ordinary one.
    pub stray_share: f64,
    pub stray_spread_mm: f64,
    /// Extra lift needed by the first touch at a new spot, which then reads lower.
    pub first_touch_mm: f64,
    /// How much that differs from spot to spot, one standard deviation.
    pub first_touch_spread_mm: f64,
    /// Lift at which the carriage bottoms out and the nozzle is driven into the bed.
    pub max_lift_mm: f64,
}
impl Default for Tap {
    fn default() -> Self {
        Self {
            carriage: true,
            trigger_mm: 1.5,
            touch_spread_mm: 0.0,
            stray_share: 0.0,
            stray_spread_mm: 0.0,
            first_touch_mm: 0.0,
            first_touch_spread_mm: 0.0,
            max_lift_mm: 4.0,
        }
    }
}

/// Belt and mass resonance for X and Y.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Resonance {
    pub hz: [f64; 2],
    pub damping: [f64; 2],
    /// Moving mass at which `hz` was measured.
    pub mass_kg: [f64; 2],
    /// Added to the toolhead since; it lowers both frequencies.
    pub extra_mass_kg: f64,
    pub friction_n: [f64; 2],
}
impl Default for Resonance {
    fn default() -> Self {
        Self {
            hz: [49.4, 35.6],
            damping: [0.06, 0.06],
            mass_kg: [0.65, 1.25],
            extra_mass_kg: 0.0,
            friction_n: [2.0, 3.0],
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Torque {
    /// Lose steps whenever a motor is overloaded. Off: the position always follows the steps,
    /// except while the fault `crashed_toolhead` holds the toolhead.
    pub skip_steps: bool,
    pub holding_nm: f64,
    /// Current at which `holding_nm` was rated.
    pub rated_amps: f64,
    /// Motor speed above which torque falls, in turns per second.
    pub corner_rps: f64,
    /// Stiffness of the Z belts and frame against the nozzle being driven into the bed.
    pub z_stiffness_n_mm: f64,
}
impl Default for Torque {
    fn default() -> Self {
        Self {
            skip_steps: false,
            holding_nm: 0.59,
            rated_amps: 2.0,
            corner_rps: 8.0,
            z_stiffness_n_mm: 200.0,
        }
    }
}

/// Heat stores in J/K, conductances in W/K, times in seconds.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct HeatConfig {
    pub room_c: f64,
    /// Temperature of the hotend at time zero. The room's if left out, as for everything else.
    pub hotend_start_c: Option<f64>,

    /// The ceramic heater inside the hotend.
    pub core_j_k: f64,
    pub core_to_nozzle_w_k: f64,
    /// How much the heater's resistance rises per degree above 25 C. It gives less when hot.
    pub core_ptc_per_k: f64,
    /// Block and nozzle.
    pub nozzle_j_k: f64,
    pub nozzle_loss_w_k: f64,
    /// Extra loss with the part fan at full speed.
    pub nozzle_fan_loss_w_k: f64,
    /// Air around the nozzle, between the chamber's temperature (0) and the bed's (1).
    pub nozzle_air_bed_share: f64,
    /// Share of the nozzle's loss that goes through the heat break into the toolhead.
    pub nozzle_to_toolhead: f64,
    /// The hotend's thermistor feels the nozzle after this delay, and then with this lag.
    pub nozzle_sensor_delay_s: f64,
    pub nozzle_sensor_s: f64,

    /// Silicone heater, with the thermistor in it.
    pub pad_j_k: f64,
    /// As `core_ptc_per_k`, for the bed's heater.
    pub pad_ptc_per_k: f64,
    pub pad_to_plate_w_k: f64,
    /// Aluminum plate.
    pub plate_j_k: f64,
    pub plate_to_surface_w_k: f64,
    /// Magnet and print sheet.
    pub surface_j_k: f64,
    pub surface_loss_w_k: f64,
    pub underside_loss_w_k: f64,
    /// Extra loss to the chamber with every bed fan at full speed, half from each side.
    pub bed_fan_loss_w_k: f64,

    /// Air and thin surfaces: what the chamber sensor feels.
    pub chamber_j_k: f64,
    /// Straight to the room, through gaps.
    pub chamber_loss_w_k: f64,
    pub chamber_to_shell_w_k: f64,
    /// Panels, frame and everything slow.
    pub shell_j_k: f64,
    pub shell_loss_w_k: f64,

    /// Toolhead board and what's around it, with its own steady heat.
    pub toolhead_w: f64,
    pub toolhead_j_k: f64,
    /// With the hotend fan stopped.
    pub toolhead_loss_w_k: f64,
    /// Extra with it at full speed.
    pub toolhead_fan_loss_w_k: f64,

    pub electronics_w: f64,
    pub electronics_j_k: f64,
    pub electronics_loss_w_k: f64,
    pub electronics_fan_loss_w_k: f64,
}
/// Example values for an ordinary Voron 2.4 in a closed enclosure, rounded. The README explains each.
impl Default for HeatConfig {
    fn default() -> Self {
        Self {
            room_c: 25.0,
            hotend_start_c: None,
            core_j_k: 0.22,
            core_to_nozzle_w_k: 0.65,
            core_ptc_per_k: 0.0053,
            nozzle_j_k: 5.8,
            nozzle_loss_w_k: 0.073,
            nozzle_fan_loss_w_k: 0.02,
            nozzle_air_bed_share: 0.18,
            nozzle_to_toolhead: 0.15,
            nozzle_sensor_delay_s: 0.2,
            nozzle_sensor_s: 0.8,
            pad_j_k: 1950.0,
            pad_ptc_per_k: 0.0046,
            pad_to_plate_w_k: 11.0,
            plate_j_k: 2450.0,
            plate_to_surface_w_k: 60.0,
            surface_j_k: 550.0,
            surface_loss_w_k: 2.6,
            underside_loss_w_k: 1.6,
            bed_fan_loss_w_k: 14.0,
            chamber_j_k: 11000.0,
            chamber_loss_w_k: 0.0,
            chamber_to_shell_w_k: 17.0,
            shell_j_k: 88000.0,
            shell_loss_w_k: 33.0,
            toolhead_w: 2.6,
            toolhead_j_k: 6.4,
            toolhead_loss_w_k: 0.07,
            toolhead_fan_loss_w_k: 0.12,
            electronics_w: 25.0,
            electronics_j_k: 600.0,
            electronics_loss_w_k: 1.2,
            electronics_fan_loss_w_k: 3.0,
        }
    }
}

/// Distances are measured up from the nozzle along the filament's path.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct FilamentConfig {
    pub diameter_mm: f64,
    pub loaded: bool,
    pub length_mm: f64,
    pub tool: u8,
    /// One of `MATERIALS`, and "#rrggbb".
    pub material: String,
    pub color: String,
    pub gears_mm: f64,
    /// Pressure lag at the material's usual temperature. Equal to the pressure advance that
    /// cancels it.
    pub lag_s: f64,
    /// The lag grows by a factor of e for every this many degrees colder.
    pub viscosity_c: f64,
    pub max_flow_mm3_s: f64,
    /// Heat to melt it, J per mm^3 per K.
    pub heat_j_mm3_k: f64,
    /// Squeezed filament beyond this makes the gears slip.
    pub max_squeeze_mm: f64,
}
impl Default for FilamentConfig {
    fn default() -> Self {
        Self {
            diameter_mm: 1.75,
            loaded: true,
            length_mm: 330_000.0,
            tool: 0,
            material: "ASA".into(),
            color: "#1c1c1e".into(),
            gears_mm: 45.0,
            lag_s: 0.035,
            viscosity_c: 40.0,
            max_flow_mm3_s: 24.0,
            heat_j_mm3_k: 0.0021,
            max_squeeze_mm: 1.5,
        }
    }
}

/// What soft plastic does by itself: seep out of the nozzle and sag in the air. All of it is
/// estimated; the README says from what.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SoftConfig {
    /// Plastic that seeps from an open nozzle at the material's usual temperature once the gears
    /// stop, if no retraction holds it back. More when it's hotter, as `filament.viscosity_c` says.
    pub seep_mm3: f64,
    /// How long that takes.
    pub seep_s: f64,
    /// How stiff the plastic is at its usual temperature when nothing but its weight pulls on it.
    pub viscosity_pa_s: f64,
    /// How long a strand 1 mm thick takes to cool in still air. It goes with the thickness squared.
    pub cooling_s: f64,
    /// Cooling that the part fan adds at full speed, in times that of still air.
    pub fan_cooling: f64,
}
impl Default for SoftConfig {
    fn default() -> Self {
        Self {
            seep_mm3: 0.6,
            seep_s: 0.5,
            viscosity_pa_s: 8000.0,
            cooling_s: 17.5,
            fan_cooling: 3.0,
        }
    }
}

/// A kind of plastic: softest temperature at which it can be pushed through the nozzle, and the
/// usual printing temperature, at which the pressure lag and flow limit hold.
#[derive(Clone, Copy, Debug)]
pub struct Material {
    pub name: &'static str,
    pub melt_c: f64,
    pub usual_c: f64,
}

pub const MATERIALS: [Material; 8] = [
    Material { name: "PLA", melt_c: 160.0, usual_c: 215.0 },
    Material { name: "PETG", melt_c: 180.0, usual_c: 245.0 },
    Material { name: "ABS", melt_c: 170.0, usual_c: 255.0 },
    Material { name: "ASA", melt_c: 170.0, usual_c: 255.0 },
    Material { name: "TPU", melt_c: 170.0, usual_c: 230.0 },
    Material { name: "PC", melt_c: 200.0, usual_c: 275.0 },
    Material { name: "PA", melt_c: 210.0, usual_c: 265.0 },
    Material { name: "PVA", melt_c: 160.0, usual_c: 215.0 },
];

/// The material called `name`, whatever the case. "ABS-GF" and "PLA+" count as ABS and PLA.
pub fn material(name: &str) -> Option<Material> {
    let name = name.to_ascii_uppercase();
    let stem = name.split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
    MATERIALS.into_iter().find(|m| m.name == stem)
}

/// Print sheets that `change_plate` knows.
pub const PLATES: [&str; 4] = ["textured_pei", "smooth_pei", "satin_pei", "garolite"];

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct BeadConfig {
    /// How far the real path may stray from a bead's straight line.
    pub path_tolerance_mm: f64,
    pub height_tolerance_mm: f64,
    /// Change in cross-section that starts a new bead, as a fraction.
    pub flow_tolerance: f64,
    /// Cell of the map that remembers how high the print is.
    pub map_cell_mm: f64,
}
impl Default for BeadConfig {
    fn default() -> Self {
        Self {
            path_tolerance_mm: 0.02,
            height_tolerance_mm: 0.015,
            flow_tolerance: 0.25,
            map_cell_mm: 0.25,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Drives {
    /// CoreXY belt that moves X + Y. Klipper's `stepper_x`.
    A,
    /// CoreXY belt that moves X - Y. Klipper's `stepper_y`.
    B,
    /// Gantry corner: front-left.
    Z0,
    /// Rear-left.
    Z1,
    /// Rear-right.
    Z2,
    /// Front-right.
    Z3,
    Extruder,
    /// Gears of one of the changer's lanes, which names this motor.
    Lane,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MotorConfig {
    pub name: String,
    pub drives: Drives,
    /// The DIR level that moves the axis in its positive direction. `dir_pin: !X` in a config
    /// that works on the real printer means low, so `false`.
    pub positive_dir_high: bool,
    pub rotation_distance: f64,
    #[serde(default = "one")]
    pub gear_ratio: f64,
    #[serde(default = "full_steps")]
    pub full_steps: u32,
}
fn full_steps() -> u32 {
    200
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Heats {
    Nozzle,
    Bed,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HeaterConfig {
    pub name: String,
    pub heats: Heats,
    pub power_w: f64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    /// The hotend's thermistor, which lags the nozzle.
    Nozzle,
    /// The bed's thermistor, in the heater pad.
    Bed,
    /// The print sheet. No printer measures this.
    BedSurface,
    Chamber,
    Toolhead,
    Electronics,
    Room,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SensorConfig {
    pub name: String,
    pub at: Place,
    /// Standard deviation of one reading.
    #[serde(default)]
    pub noise_c: f64,
    #[serde(default)]
    pub offset_c: f64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FanCools {
    Part,
    Hotend,
    Electronics,
    /// Bed fans: move heat from the bed into the chamber.
    Bed,
    Nothing,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FanConfig {
    pub name: String,
    pub cools: FanCools,
    pub max_rps: f32,
    #[serde(default = "spin_up")]
    pub spin_up_s: f32,
    /// A stopped fan stays stopped below this.
    #[serde(default = "start_duty")]
    pub start_duty: f32,
}
fn spin_up() -> f32 {
    0.4
}
fn start_duty() -> f32 {
    0.1
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Axis {
    X,
    Y,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SwitchConfig {
    pub name: String,
    #[serde(flatten)]
    pub kind: SwitchKind,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SwitchKind {
    /// Pressed at or beyond a position.
    AxisMax { axis: Axis, at: f64 },
    /// Pressed at or before a position.
    AxisMin { axis: Axis, at: f64 },
    Tap,
    /// Triggered while filament is at this height above the nozzle.
    Filament { above_nozzle_mm: f64 },
    /// Filament at a lane's switch, before its gears or after them.
    LaneEntry { lane: usize },
    LaneExit { lane: usize },
    /// Set by the user with `Machine::set_switch`: knob, stop button.
    Manual,
}

impl MachineConfig {
    /// Reads the `[machine]` table out of a whole build file.
    pub fn from_build_file(text: &str) -> Result<Self, ConfigError> {
        let mut file: toml::Table =
            toml::from_str(text).or_else(|e| err(format!("not valid TOML: {e}")))?;
        let Some(table) = file.remove("machine") else {
            return err("the build file has no [machine] section");
        };
        let cfg: Self = table.try_into().or_else(|e| err(format!("{e}")))?;
        cfg.check()?;
        Ok(cfg)
    }

    /// The tests' machine, from `machines/example.toml`.
    pub fn example() -> Self {
        Self::from_build_file(include_str!("../machines/example.toml")).expect("built-in machine")
    }

    pub fn check(&self) -> Result<(), ConfigError> {
        use Drives::*;
        for need in [A, B, Z0, Z1, Z2, Z3] {
            let n = self.motors.iter().filter(|m| m.drives == need).count();
            if n != 1 {
                return err(format!("{n} motors drive {need:?}; it needs exactly one"));
            }
        }
        if self.motors.iter().filter(|m| m.drives == Extruder).count() > 1 {
            return err("only one extruder motor is supported so far");
        }
        let lanes = self.changer.as_ref().map_or(&[][..], |c| &c.lanes);
        if let Some(c) = &self.changer {
            c.check(self.filament.gears_mm)?;
        }
        for l in lanes {
            if !self.motors.iter().any(|m| m.name == l.motor && m.drives == Lane) {
                return err(format!("changer: no motor {:?} that drives a lane", l.motor));
            }
        }
        if self.motors.iter().filter(|m| m.drives == Lane).count() != lanes.len() {
            return err("changer: every motor that drives a lane needs one lane");
        }
        for s in &self.switches {
            if let SwitchKind::LaneEntry { lane } | SwitchKind::LaneExit { lane } = s.kind {
                if lane >= lanes.len() {
                    return err(format!("switch {}: there is no lane {lane}", s.name));
                }
            }
        }
        if !self.readings.is_empty() && self.changer.is_none() {
            return err("readings: only a changer has any");
        }
        for m in &self.motors {
            if !(m.rotation_distance > 0.0 && m.gear_ratio > 0.0 && m.full_steps > 0) {
                return err(format!("motor {} needs positive distances and ratios", m.name));
            }
        }
        let c = &self.gantry.corners;
        if c[1][0] <= c[0][0] || c[1][1] <= c[0][1] {
            return err("gantry.corners must be front-left, then rear-right");
        }
        for (name, r) in [("frame.x", self.frame.x), ("frame.y", self.frame.y)] {
            if r[1] <= r[0] {
                return err(format!("{name} must be [low, high]"));
            }
        }
        if self.bed.max[0] <= self.bed.min[0] || self.bed.max[1] <= self.bed.min[1] {
            return err("bed.max must be beyond bed.min");
        }
        if let Some(m) = &self.bed.mesh {
            let cols = m.points.first().map_or(0, Vec::len);
            if m.points.len() < 2 || cols < 2 || m.points.iter().any(|r| r.len() != cols) {
                return err("bed.mesh needs at least 2 x 2 points, in rows of equal length");
            }
            if m.max[0] <= m.min[0] || m.max[1] <= m.min[1] {
                return err("bed.mesh.max must be beyond bed.mesh.min");
            }
        }
        if self.tap.max_lift_mm < self.tap.trigger_mm {
            return err("tap.max_lift_mm is less than tap.trigger_mm");
        }
        if self.beads.map_cell_mm < 0.05 {
            return err("beads.map_cell_mm must be at least 0.05");
        }
        let r = &self.resonance;
        if r.hz.iter().any(|f| !(1.0..=400.0).contains(f)) || r.mass_kg.iter().any(|m| *m <= 0.0) {
            return err("resonance.hz must be 1 to 400, and mass_kg positive");
        }
        let h = &self.heat;
        if !(0.0..=10.0).contains(&h.nozzle_sensor_delay_s) {
            return err("heat.nozzle_sensor_delay_s must be 0 to 10");
        }
        for (name, store, w_k) in [
            ("core", h.core_j_k, h.core_to_nozzle_w_k),
            ("nozzle", h.nozzle_j_k, h.core_to_nozzle_w_k),
            ("nozzle_sensor", h.nozzle_sensor_s, 1.0),
            ("pad", h.pad_j_k, h.pad_to_plate_w_k),
            ("plate", h.plate_j_k, h.pad_to_plate_w_k + h.plate_to_surface_w_k),
            ("surface", h.surface_j_k, h.plate_to_surface_w_k),
            ("chamber", h.chamber_j_k, h.chamber_to_shell_w_k),
            ("shell", h.shell_j_k, h.chamber_to_shell_w_k),
            ("toolhead", h.toolhead_j_k, h.toolhead_fan_loss_w_k),
            ("electronics", h.electronics_j_k, h.electronics_fan_loss_w_k),
        ] {
            // Quicker than this and the 50 ms integration step would blow up.
            if store <= 0.0 || store < 0.05 * w_k {
                return err(format!("heat: the {name} store is too small for what it's joined to"));
            }
        }
        let f = &self.filament;
        if f.lag_s <= 0.0 || f.diameter_mm <= 0.0 || f.viscosity_c <= 0.0 {
            return err("filament.lag_s, diameter_mm and viscosity_c must be positive");
        }
        let s = &self.soft;
        if s.seep_mm3 < 0.0 || s.seep_s <= 0.0 || s.viscosity_pa_s <= 0.0 || s.cooling_s < 0.0 {
            return err("soft.seep_s and viscosity_pa_s must be positive, the rest not negative");
        }
        if material(&f.material).is_none() {
            return err(format!("unknown filament.material \"{}\"", f.material));
        }
        if !PLATES.contains(&self.bed.plate_type.as_str()) {
            return err(format!("unknown bed.plate_type \"{}\"", self.bed.plate_type));
        }
        Ok(())
    }
}
