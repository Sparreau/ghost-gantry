//! What a person can do to the machine: the browser's commands, and faults to switch on.
//! Anything unsafe or impossible is refused with a sentence that says why and what to do.

use crate::color::parse_hex;
use crate::config::{material, FanCools, Material, Place, MATERIALS, PLATES};
use crate::filament::{area_mm2, Stuff};
use crate::state::Spool;
use crate::Machine;
use serde::Serialize;
use sim_types::{Id, Ns};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Hands off anything hotter.
pub(crate) const TOUCH_C: f64 = 60.0;
/// Room needed to lift the print sheet off.
const SHEET_ROOM_MM: f64 = 10.0;
/// The extruder's gears and heat break only take filament this thick.
const DIAMETERS_MM: std::ops::RangeInclusive<f64> = 1.6..=1.9;
/// Nothing may have moved for this long.
const STILL_NS: Ns = 500_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    LooseBelt,
    CloggedNozzle,
    TangledSpool,
    PartFanStopped,
    HotendFanStopped,
    HotendHeaterDead,
    BedHeaterDead,
    HotendSensorLoose,
    TapStuck,
    PrintLoose,
    CrashedToolhead,
    CanDropout,
    StuckFilament,
    EmptySpool,
    FailedCut,
}

/// Every fault, with its name in the protocol and what to call it on screen. `TapStuck` is only
/// offered where there's a Tap.
pub const FAULTS: [(Fault, &str, &str); 11] = [
    (Fault::LooseBelt, "loose_belt", "Loose X/Y belts"),
    (Fault::CloggedNozzle, "clogged_nozzle", "Clogged nozzle"),
    (Fault::TangledSpool, "tangled_spool", "Tangled spool"),
    (Fault::PartFanStopped, "part_fan_stopped", "Part fan stopped"),
    (Fault::HotendFanStopped, "hotend_fan_stopped", "Hotend fan stopped"),
    (Fault::HotendHeaterDead, "hotend_heater_dead", "Hotend heater dead"),
    (Fault::BedHeaterDead, "bed_heater_dead", "Bed heater dead"),
    (Fault::HotendSensorLoose, "hotend_sensor_loose", "Hotend thermistor fell out"),
    (Fault::TapStuck, "tap_stuck", "Tap never triggers"),
    (Fault::PrintLoose, "print_loose", "Print comes off the bed"),
    (Fault::CrashedToolhead, "crashed_toolhead", "Toolhead hits something, once"),
];

/// One more, if the toolhead board is on a CAN cable.
pub const CAN_FAULT: (Fault, &str, &str) =
    (Fault::CanDropout, "can_dropout", "Toolhead board's CAN cable loses contact");

/// More of them, on a printer with a filament changer. They act on the lane in use.
pub const CHANGER_FAULTS: [(Fault, &str, &str); 3] = [
    (Fault::StuckFilament, "stuck_filament", "Filament stuck in its lane"),
    (Fault::EmptySpool, "empty_spool", "Spool runs out now"),
    (Fault::FailedCut, "failed_cut", "Cutter doesn't cut"),
];

/// One line of the list the page shows.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FaultState {
    pub name: &'static str,
    pub title: &'static str,
    pub on: bool,
}

fn list<'a>(names: impl IntoIterator<Item = &'a str>) -> String {
    names.into_iter().collect::<Vec<_>>().join(", ")
}

pub(crate) fn stuff(tool: u8, diameter: f64, m: Material) -> Stuff {
    Stuff { tool, area_mm2: area_mm2(diameter), melt_c: m.melt_c, reference_c: m.usual_c }
}

impl Machine {
    pub(crate) fn check_still(&self, t: Ns) -> Result<(), String> {
        if self.last_step > 0 && t < self.last_step + STILL_NS {
            return Err("The printer is moving. Wait until it stops.".into());
        }
        Ok(())
    }

    fn check_cool(&mut self, t: Ns) -> Result<(), String> {
        self.heat.advance(t);
        let c = self.heat.at(Place::BedSurface);
        if c >= TOUCH_C {
            return Err(format!(
                "The print sheet is at {c:.0} °C. Let it cool below {TOUCH_C:.0} °C first."
            ));
        }
        Ok(())
    }

    /// Push the end of a new spool in as far as the extruder's gears. Klipper then has to feed
    /// it to the nozzle, as on the real printer.
    pub fn load_filament(&mut self, t: Ns, spool: Spool) -> Result<(), String> {
        self.advance(t);
        if self.changer.is_none() && self.filament.is_loaded() {
            return Err(format!(
                "There's already filament in the extruder ({}, tool {}). Unload it first.",
                self.spool.material, self.spool.tool
            ));
        }
        // A lane takes a new spool while another one prints.
        if self.changer.is_none() {
            self.check_still(t)?;
        }
        let Some(m) = material(&spool.material) else {
            let known = list(MATERIALS.iter().map(|m| m.name));
            return Err(format!("Unknown material \"{}\". Known: {known}.", spool.material));
        };
        if !DIAMETERS_MM.contains(&spool.diameter) {
            return Err(format!(
                "This extruder takes 1.75 mm filament, not {} mm.",
                spool.diameter
            ));
        }
        let Some(color) = parse_hex(&spool.color) else {
            return Err(format!("\"{}\" isn't a color like #1c1c1e.", spool.color));
        };
        if !(spool.length_mm > 0.0 && spool.length_mm.is_finite()) {
            return Err("The spool is empty.".into());
        }
        if let Some(c) = &mut self.changer {
            let tool = spool.tool;
            c.load(spool)?;
            self.colors.palette.set_tool(tool, color);
            return Ok(());
        }
        self.filament.insert(spool.length_mm, stuff(spool.tool, spool.diameter, m));
        self.spool = spool;
        Ok(())
    }

    /// Pull the filament out of the extruder. Its gears have to have let go of it.
    pub fn unload_filament(&mut self, t: Ns, tool: u8) -> Result<(), String> {
        self.advance(t);
        if let Some(c) = &mut self.changer {
            return c.unload(tool);
        }
        if !self.filament.is_loaded() {
            return Err("There's no filament in the extruder.".into());
        }
        if self.filament.tool() != tool {
            return Err(format!(
                "Tool {tool} isn't loaded; tool {} is.",
                self.filament.tool()
            ));
        }
        self.check_still(t)?;
        if !self.filament.pull_out() {
            return Err("The extruder still grips the filament. Heat the nozzle and run \
                        UNLOAD_FILAMENT first."
                .into());
        }
        Ok(())
    }

    /// End the spool this far above the nozzle, to try a runout.
    pub fn cut_filament(&mut self, t: Ns, above_nozzle_mm: f64) {
        self.advance(t);
        self.filament.cut_at(above_nozzle_mm);
    }

    fn clear_plate(&mut self) {
        self.layers.clear(&self.bed);
        self.colors.palette.clear();
        self.colors.listed = Default::default();
    }

    /// Take the print off the bed.
    pub fn clear_bed(&mut self, t: Ns) -> Result<(), String> {
        self.advance(t);
        self.check_still(t)?;
        self.check_cool(t)?;
        self.clear_plate();
        Ok(())
    }

    /// Swap the print sheet. Whatever is on it goes with it.
    pub fn change_plate(&mut self, t: Ns, plate_type: &str) -> Result<(), String> {
        self.advance(t);
        if !PLATES.contains(&plate_type) {
            return Err(format!("Unknown plate \"{plate_type}\". Known: {}.", list(PLATES)));
        }
        self.check_still(t)?;
        self.check_cool(t)?;
        let z = self.nozzle_at(t).z;
        if z < SHEET_ROOM_MM {
            return Err(format!(
                "The nozzle is {z:.1} mm above the bed. Raise it to {SHEET_ROOM_MM:.0} mm so the \
                 sheet can come off."
            ));
        }
        self.clear_plate();
        self.plate_type = plate_type.into();
        Ok(())
    }

    /// Press or release a `manual` switch.
    pub fn set_switch(&mut self, switch: Id, on: bool) {
        if let Some(s) = self.manual.get_mut(switch as usize) {
            *s = on;
        }
    }

    /// Slide the toolhead by hand.
    pub fn move_by_hand(&mut self, t: Ns, x: f64, y: f64) -> Result<(), String> {
        self.advance(t);
        let (a, b) = (self.drive.a, self.drive.b);
        if self.motors[a].enabled || self.motors[b].enabled {
            return Err("The X and Y motors are holding the toolhead. Turn them off first.".into());
        }
        let [x, y] = self.within_frame([x, y]);
        self.layers.rest(&self.bed);
        let (ma, mb) = (self.motors[a].mm(), self.motors[b].mm());
        self.motors[a].drag(x + y - ma);
        self.motors[b].drag(x - y - mb);
        let [x, y] = self.exact_xy(t);
        self.spring[0].rest_at(x);
        self.spring[1].rest_at(y);
        Ok(())
    }

    pub fn faults(&self) -> Vec<FaultState> {
        let on = |f: &Fault| self.faults.contains(f);
        self.known_faults().map(|(f, name, title)| FaultState { name, title, on: on(f) }).collect()
    }

    fn known_faults(&self) -> impl Iterator<Item = &'static (Fault, &'static str, &'static str)> {
        let more: &[_] = if self.changer.is_some() { &CHANGER_FAULTS } else { &[] };
        let tap = self.cfg.tap.carriage;
        let fits = move |f: &&(Fault, &str, &str)| tap || f.0 != Fault::TapStuck;
        FAULTS.iter().filter(fits).chain(self.can_cable.as_ref().map(|_| &CAN_FAULT)).chain(more)
    }

    /// The toolhead board is on a CAN cable, whose messages someone else carries. `broken` says
    /// when to drop them. Adds the fault `can_dropout`.
    pub fn set_can_cable(&mut self, broken: Arc<AtomicBool>) {
        self.can_cable = Some(broken);
    }

    /// Put a new blade in the cutter.
    pub fn new_blade(&mut self) {
        if let Some(c) = &mut self.changer {
            c.new_blade();
        }
    }

    /// Switch a fault on or off by its name in `FAULTS`.
    pub fn set_fault(&mut self, t: Ns, name: &str, on: bool) -> Result<(), String> {
        let Some((fault, ..)) = self.known_faults().find(|f| f.1 == name) else {
            let known = list(self.known_faults().map(|f| f.1));
            return Err(format!("Unknown fault \"{name}\". Known: {known}."));
        };
        self.advance(t);
        self.heat.advance(t);
        self.faults.retain(|f| f != fault);
        if on {
            self.faults.push(*fault);
        }
        match fault {
            Fault::LooseBelt => self.spring.iter_mut().for_each(|s| s.set_loose(on)),
            Fault::CloggedNozzle => self.filament.clogged = on,
            Fault::TangledSpool => match &mut self.changer {
                Some(c) => c.set_tangled(on),
                None => self.filament.set_tangled(on),
            },
            Fault::StuckFilament | Fault::EmptySpool | Fault::FailedCut => {
                let c = self.changer.as_mut().expect("only a changer has these");
                match fault {
                    Fault::StuckFilament => c.set_stuck(on),
                    Fault::FailedCut => c.set_blunt(on),
                    _ if on => c.empty_spool(),
                    _ => {}
                }
            }
            Fault::PartFanStopped => self.heat.break_fans(FanCools::Part, on),
            Fault::HotendFanStopped => self.heat.break_fans(FanCools::Hotend, on),
            Fault::HotendHeaterDead => self.heat.dead[0] = on,
            Fault::BedHeaterDead => self.heat.dead[1] = on,
            Fault::HotendSensorLoose => self.heat.sensor_loose = on,
            Fault::TapStuck => {}
            Fault::PrintLoose => self.layers.set_unstuck(on),
            // It happens at the next fast move, and then the fault is over.
            Fault::CrashedToolhead => self.snag = None,
            Fault::CanDropout => {
                let cable = self.can_cable.as_ref().expect("known only with a cable");
                cable.store(on, Ordering::Relaxed);
            }
        }
        self.after_heat_step(t);
        Ok(())
    }

    pub(crate) fn has_fault(&self, f: Fault) -> bool {
        self.faults.contains(&f)
    }
}
