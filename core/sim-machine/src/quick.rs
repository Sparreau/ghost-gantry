//! What quick look needs: a perfect printer to start from, and ways past what Klipper's batch mode
//! leaves out. See "Quick look" in `docs/architecture.md`.

use crate::config::{Drives, Heats, SwitchKind};
use crate::{hands, Machine, MachineConfig};
use sim_types::Ns;

/// More filament than any print takes.
const ENDLESS_MM: f64 = 1e8;

impl MachineConfig {
    /// As after perfect homing, leveling and bed measuring, with filament at the nozzle: the bed is
    /// flat and the gantry level. A filament changer is left out, and its motors with it.
    pub fn ideal(mut self) -> Self {
        self.bed.mesh = None;
        self.bed.bowl_mm = 0.0;
        self.gantry.start_heights = [self.gantry.start_heights[0]; 4];
        self.filament.loaded = true;
        self.filament.length_mm = ENDLESS_MM;
        self.changer = None;
        self.readings.clear();
        self.motors.retain(|m| m.drives != Drives::Lane);
        let of_lane =
            |k: &SwitchKind| matches!(k, SwitchKind::LaneEntry { .. } | SwitchKind::LaneExit { .. });
        self.switches.retain(|s| !of_lane(&s.kind));
        self
    }
}

impl Machine {
    /// Puts the nozzle here, whatever the motors did, with the gantry level. Their angles stay.
    pub fn place(&mut self, t: Ns, [x, y, z]: [f64; 3]) {
        self.advance(t);
        self.layers.rest(&self.bed);
        let corners = self.drive.z.map(|m| (m, z));
        for (m, mm) in [(self.drive.a, x + y), (self.drive.b, x - y)].into_iter().chain(corners) {
            self.motors[m].start_mm += mm - self.motors[m].mm();
        }
        self.spring[0].rest_at(x);
        self.spring[1].rest_at(y);
        let at = self.exact_xyz(t);
        self.layers.jump(at);
    }

    /// This heater and what it heats are this hot from now on, and no temperature changes by
    /// itself any more.
    pub fn hold_temperature(&mut self, t: Ns, heats: Heats, c: f64) {
        self.advance(t);
        self.heat.advance(t);
        self.heat.hold(heats, c);
        self.after_heat_step(t);
    }

    /// What comes out of the nozzle next is this tool's filament.
    pub fn use_tool(&mut self, t: Ns, tool: u8) {
        self.advance(t);
        let f = &self.cfg.filament;
        let material = crate::config::material(&f.material).expect("checked: a known material");
        self.filament.become_stuff(hands::stuff(tool, f.diameter_mm, material));
    }

    /// Beads finished.
    pub fn bead_count(&self) -> usize {
        self.layers.count()
    }

    /// Filament the extruder's motor has fed.
    pub fn extruder_mm(&self) -> f64 {
        self.drive.extruder.map_or(0.0, |e| self.motors[e].mm())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sim_types::World;

    const S: Ns = 1_000_000_000;

    fn machine() -> Machine {
        Machine::new(MachineConfig::example().ideal()).unwrap()
    }

    #[test]
    fn the_nozzle_goes_where_its_put_and_moves_on_from_there() {
        let mut m = machine();
        for motor in 0..7 {
            m.motor_power(0, motor, true, 0.8);
        }
        m.place(S, [100.0, 50.0, 0.2]);
        for (is, want) in m.exact_xyz(S).into_iter().zip([100.0, 50.0, 0.2]) {
            assert!((is - want).abs() < 1e-9, "{is} {want}");
        }
        // 200 full steps are a turn, 40 mm of belt: X and Y go 20 mm each
        let high = m.config().motors[0].positive_dir_high;
        for i in 0..200 {
            m.step(S + i * 1_000_000, 0, high, 1);
        }
        let [x, y, z] = m.exact_xyz(2 * S);
        assert!((x - 120.0).abs() < 1e-9 && (y - 70.0).abs() < 1e-9 && (z - 0.2).abs() < 1e-9);
        assert_eq!(m.beads().snapshot().len(), 0);
    }

    #[test]
    fn a_held_temperature_stays() {
        let mut m = machine();
        m.hold_temperature(S, Heats::Nozzle, 245.0);
        m.hold_temperature(S, Heats::Bed, 110.0);
        let s = m.snapshot(600 * S);
        let sensor = |name: &str| s.temps[m.sensor_id(name).unwrap() as usize];
        assert_eq!((sensor("extruder"), sensor("heater_bed")), (245.0, 110.0));
        m.hold_temperature(601 * S, Heats::Nozzle, 220.0);
        assert_eq!(m.heat.nozzle_c(), 220.0);
    }

    #[test]
    fn no_thread_follows_a_nozzle_that_was_put_elsewhere() {
        let mut m = machine();
        for motor in 0..7 {
            m.motor_power(0, motor, true, 0.8);
        }
        m.hold_temperature(0, Heats::Nozzle, 290.0);
        let mut t = 0;
        for y in [20.0, 200.0] {
            m.place(t, [100.0, y, 0.2]);
            for i in 0..20_000 {
                t += 50_000;
                m.step(t, 0, m.config().motors[0].positive_dir_high, 16);
                // First some way without plastic
                if i > 5000 && i % 5 == 0 {
                    m.step(t, 6, m.config().motors[6].positive_dir_high, 16);
                }
            }
            // Long enough to stop flowing
            t += 200_000_000;
        }
        m.place(t, [20.0, 20.0, 5.0]);
        let beads: Vec<_> = m.beads().snapshot().iter().collect();
        let far = |p: [f32; 3]| p[1] > 199.0;
        assert!(beads.iter().any(|b| far(b.end)) && beads.iter().any(|b| !far(b.start)));
        assert!(beads.iter().all(|b| far(b.start) == far(b.end)), "{beads:?}");
    }

    #[test]
    fn beads_carry_the_tool_that_laid_them() {
        let mut m = machine();
        for motor in 0..7 {
            m.motor_power(0, motor, true, 0.8);
        }
        m.hold_temperature(0, Heats::Nozzle, 245.0);
        m.place(0, [100.0, 50.0, 0.2]);
        let mut t = S;
        for tool in [0, 3] {
            m.use_tool(t, tool);
            for i in 0..20_000 {
                t += 50_000;
                m.step(t, 0, m.config().motors[0].positive_dir_high, 16);
                if i % 5 == 0 {
                    m.step(t, 6, m.config().motors[6].positive_dir_high, 16);
                }
            }
            t += S;
            m.exact_xyz(t);
        }
        let tools: Vec<u8> = m.beads().snapshot().iter().map(|b| b.tool).collect();
        assert!(tools.starts_with(&[0]) && tools.ends_with(&[3]) && tools.is_sorted(), "{tools:?}");
    }
}
