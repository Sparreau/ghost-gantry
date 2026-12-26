//! What soft plastic does by itself: it seeps out of a hot nozzle, and sags where nothing holds it
//! up. Both are estimates; the README says what they rest on.

use crate::config::SoftConfig;

/// kg/m^3 and m/s^2: ABS and ASA.
const DENSITY: f64 = 1040.0;
const GRAVITY: f64 = 9.81;

pub struct Soft {
    cfg: SoftConfig,
    /// Degrees that make plastic e times as stiff.
    viscosity_c: f64,
    /// How much stiffer the plastic at the nozzle is than at its usual temperature.
    thick: f64,
    /// How long a strand 1 mm thick stays as soft as it left the nozzle.
    soft_s: f64,
}

impl Soft {
    pub fn new(cfg: SoftConfig, viscosity_c: f64) -> Self {
        Self { cfg, viscosity_c, thick: f64::INFINITY, soft_s: 0.0 }
    }

    pub fn set_air(&mut self, thick: f64, nozzle_c: f64, fan: f64, air_c: f64) {
        self.thick = thick;
        // It cools toward the air exponentially, and each `viscosity_c` makes it e times as stiff.
        let time = self.cfg.cooling_s / (1.0 + self.cfg.fan_cooling * fan);
        self.soft_s = time * (self.viscosity_c / (nozzle_c - air_c).max(self.viscosity_c));
    }

    /// Plastic that seeps out in `dt` seconds, after `seeped`, with this much empty space above
    /// the nozzle. In mm^3.
    #[inline]
    pub fn seep(&self, seeped: f64, gap: f64, dt: f64) -> f64 {
        let left = self.cfg.seep_mm3 / self.thick - gap - seeped;
        left.max(0.0) * (dt / (self.cfg.seep_s * self.thick)).min(1.0)
    }

    /// How far the middle of a strand hangs down across a gap. A thick liquid thread, held at both
    /// ends, gets longer under its own weight: that gives the cube root.
    pub fn sag_mm(&self, gap_mm: f64, strand_mm: f64) -> f64 {
        let pull = 3.0 * DENSITY * GRAVITY / (128.0 * self.cfg.viscosity_pa_s) * 1e-3;
        let soft_s = self.soft_s * strand_mm * strand_mm;
        gap_mm * (pull * gap_mm * soft_s / self.thick).cbrt()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn soft(thick: f64, fan: f64) -> Soft {
        let mut s = Soft::new(SoftConfig::default(), 40.0);
        s.set_air(thick, 255.0, fan, 55.0);
        s
    }

    #[test]
    fn a_gap_sags_more_when_long_hot_or_not_cooled() {
        let cool = soft(1.0, 1.0);
        let mm = cool.sag_mm(10.0, 0.35);
        // Solved by hand: 10 * cbrt(2.989e-5 * 10 * 17.5 / 4 * 40 / 200 * 0.35^2).
        assert!((mm - 0.3176).abs() < 1e-3, "{mm}");
        let ratio = cool.sag_mm(20.0, 0.35) / mm;
        assert!((ratio - 2f64.powf(4.0 / 3.0)).abs() < 1e-9, "{ratio}");
        assert!((soft(1.0, 0.0).sag_mm(10.0, 0.35) / mm - 4f64.cbrt()).abs() < 1e-9);
        assert!((soft(0.5, 1.0).sag_mm(10.0, 0.35) / mm - 2f64.cbrt()).abs() < 1e-9);
        assert_eq!(soft(f64::INFINITY, 0.0).sag_mm(10.0, 0.35), 0.0);
    }

    #[test]
    fn a_retraction_holds_the_plastic_back() {
        // 0.8 mm of filament, and 0.1 mm.
        let (held, not) = (0.8 * 2.405, 0.1 * 2.405);
        let run = |thick: f64, gap: f64| {
            let s = soft(thick, 0.0);
            (0..2000).fold(0.0, |out, _| out + s.seep(out, gap, 1e-3))
        };
        assert_eq!(run(1.0, held), 0.0);
        assert!((run(1.0, 0.0) - 0.6).abs() < 0.02);
        assert!((run(1.0, not) - (0.6 - not)).abs() < 0.02);
        assert!(run(0.4, held / 2.0) > 0.4);
        assert_eq!(run(f64::INFINITY, 0.0), 0.0);
    }
}
