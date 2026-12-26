//! The filament's path, and the pressure between the extruder gears and the nozzle.

use crate::config::FilamentConfig;
use std::collections::VecDeque;

/// Plastic colder than the reference flows slower, by at most this factor.
const MAX_THICKENING: f64 = 20.0;
const MIN_THICKENING: f64 = 0.3;
/// A clogged nozzle is this much harder to push through.
const CLOG: f64 = 12.0;
/// Filament that still comes off a tangled spool before it pulls tight.
const TANGLE_SLACK_MM: f64 = 3.0;
/// Filament pushed exactly up to the gears is gripped, whatever its pieces add up to.
const ROUNDING: f64 = 1e-9;

/// What a piece of filament is made of.
#[derive(Clone, Copy, Debug)]
pub struct Stuff {
    pub tool: u8,
    pub area_mm2: f64,
    pub melt_c: f64,
    /// Temperature at which the configured pressure lag and flow limit hold.
    pub reference_c: f64,
}

pub fn area_mm2(diameter_mm: f64) -> f64 {
    std::f64::consts::FRAC_PI_4 * diameter_mm * diameter_mm
}

pub struct Filament {
    cfg: FilamentConfig,
    dt: f64,
    /// Filament reaches back from the hotend to (or past) the gears' position.
    loaded: bool,
    /// The loaded piece's far end, in mm above the nozzle.
    tail: f64,
    /// Older pieces left below the gears, which the loaded one pushes: the one at the nozzle
    /// first. `stub` is their length in all.
    pieces: VecDeque<(Stuff, f64)>,
    stub: f64,
    stuff: Stuff,
    /// Filament squeezed in beyond what has flowed out. Its spring is the nozzle pressure.
    /// Negative after a retraction: the length of the gap above the nozzle.
    squeeze: f64,
    /// How much stiffer the plastic at the nozzle is than at its usual temperature. Infinite when
    /// frozen.
    thick: f64,
    /// Fraction of the squeeze that flows out in a tick; zero when frozen.
    leak: f64,
    max_out: f64,
    /// Filament the gears moved, and filament they ground instead.
    pub fed_mm: f64,
    pub slipped_mm: f64,
    pub out_mm: f64,
    /// Faults. `tangled` holds the filament that will still come.
    pub clogged: bool,
    pub jammed: bool,
    tangled: Option<f64>,
}

impl Filament {
    pub fn new(cfg: FilamentConfig, stuff: Stuff, dt: f64) -> Self {
        let mut f = Self {
            dt,
            loaded: cfg.loaded,
            tail: cfg.length_mm,
            pieces: VecDeque::new(),
            stub: 0.0,
            stuff,
            squeeze: 0.0,
            thick: f64::INFINITY,
            leak: 0.0,
            max_out: 0.0,
            fed_mm: 0.0,
            slipped_mm: 0.0,
            out_mm: 0.0,
            clogged: false,
            jammed: false,
            tangled: None,
            cfg,
        };
        if !f.loaded {
            f.squeeze = -f.cfg.gears_mm;
        }
        f
    }

    pub fn set_lag(&mut self, lag_s: f64) {
        self.cfg.lag_s = lag_s;
    }

    /// Sets how easily plastic flows at a nozzle temperature.
    pub fn set_temperature(&mut self, c: f64) {
        let stuff = self.at_nozzle();
        if c < stuff.melt_c || self.jammed {
            self.thick = f64::INFINITY;
            self.leak = 0.0;
            self.max_out = 0.0;
            return;
        }
        let mut thick = ((stuff.reference_c - c) / self.cfg.viscosity_c)
            .exp()
            .clamp(MIN_THICKENING, MAX_THICKENING);
        if self.clogged {
            thick *= CLOG;
        }
        self.thick = thick;
        self.leak = 1.0 - (-self.dt / (self.cfg.lag_s * thick)).exp();
        self.max_out = self.cfg.max_flow_mm3_s / thick / stuff.area_mm2 * self.dt;
    }

    pub fn thick(&self) -> f64 {
        self.thick
    }

    /// Empty length above the nozzle, after a retraction.
    pub fn gap_mm(&self) -> f64 {
        (-self.squeeze).max(0.0)
    }

    pub fn is_frozen(&self) -> bool {
        self.leak == 0.0
    }

    /// The loaded piece's near end, in mm above the nozzle.
    pub fn tip(&self) -> f64 {
        self.stub + (-self.squeeze).max(0.0)
    }

    pub fn is_gripped(&self) -> bool {
        self.loaded && self.tip() <= self.cfg.gears_mm + ROUNDING && self.tail >= self.cfg.gears_mm
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded
    }

    /// Whether there's filament at a height above the nozzle.
    pub fn covers(&self, above_nozzle: f64) -> bool {
        above_nozzle <= self.stub
            || (self.loaded && self.tip() <= above_nozzle && above_nozzle <= self.tail)
    }

    pub fn remaining_mm(&self) -> f64 {
        if self.loaded { (self.tail - self.tip()).max(0.0) } else { 0.0 }
    }

    /// Nozzle pressure as a fraction of what makes the gears slip.
    pub fn load(&self) -> f64 {
        (self.squeeze / self.cfg.max_squeeze_mm).clamp(0.0, 1.0)
    }

    /// The piece now at the nozzle.
    pub fn at_nozzle(&self) -> Stuff {
        self.pieces.front().map_or(self.stuff, |p| p.0)
    }

    /// The piece this many mm^3 up the hotend.
    pub fn stuff_at(&self, mut mm3: f64) -> Stuff {
        for (stuff, length) in &self.pieces {
            mm3 -= length * stuff.area_mm2;
            if mm3 < 0.0 {
                return *stuff;
            }
        }
        // Nothing behind the last piece: it goes on coming.
        match self.pieces.back() {
            Some(last) if !self.loaded => last.0,
            _ => self.stuff,
        }
    }

    /// All of it turns into this, down to the nozzle.
    pub fn become_stuff(&mut self, stuff: Stuff) {
        self.stuff = stuff;
        self.pieces.iter_mut().for_each(|p| p.0 = stuff);
    }

    pub fn tool(&self) -> u8 {
        self.stuff.tool
    }

    pub fn set_tangled(&mut self, on: bool) {
        self.tangled = on.then_some(TANGLE_SLACK_MM);
    }

    /// Nothing will flow until the extruder turns or the temperature changes.
    pub fn is_settled(&self) -> bool {
        self.is_frozen() || self.squeeze <= 0.0
    }

    /// Turns the gears by `turned` mm of filament and lets one tick of plastic flow. Returns the
    /// length that came out of the nozzle.
    #[inline]
    pub fn tick(&mut self, turned: f64) -> f64 {
        let mut turned = turned;
        if let Some(slack) = &mut self.tangled {
            if turned > *slack {
                self.slipped_mm += turned - *slack;
                turned = *slack;
            }
            *slack -= turned;
        }
        if turned != 0.0 && self.is_gripped() {
            self.squeeze += turned;
            self.tail -= turned;
            self.fed_mm += turned;
            let over = self.squeeze - self.cfg.max_squeeze_mm;
            if over > 0.0 {
                self.squeeze -= over;
                self.tail += over;
                self.fed_mm -= over;
                self.slipped_mm += over;
            }
            if self.tail < self.cfg.gears_mm {
                // The end has gone past the gears. What's left can only be pushed out by the
                // next piece.
                self.leave_piece(self.tail);
                self.loaded = false;
            }
        }
        if self.squeeze <= 0.0 {
            return 0.0;
        }
        let mut out = (self.squeeze * self.leak).min(self.max_out);
        if self.squeeze < 1e-6 && !self.is_frozen() {
            out = self.squeeze;
        }
        self.squeeze -= out;
        self.out_mm += out;
        let mut gone = out;
        while let Some((_, length)) = self.pieces.front_mut() {
            if *length > gone {
                *length -= gone;
                break;
            }
            gone -= *length;
            self.pieces.pop_front();
        }
        self.stub = if self.pieces.is_empty() { 0.0 } else { (self.stub - out).max(0.0) };
        out
    }

    /// The loaded filament up to this height stays behind as a piece of its own.
    fn leave_piece(&mut self, up_to: f64) {
        let length = up_to - self.tip();
        if length > 0.0 {
            self.pieces.push_back((self.stuff, length));
            self.stub += length;
        }
    }

    /// Whether a blade at this height would meet the loaded filament.
    pub fn crosses(&self, above_nozzle: f64) -> bool {
        self.loaded && self.tip() < above_nozzle && above_nozzle < self.tail
    }

    /// A blade goes through the loaded filament.
    pub fn cut_off(&mut self, above_nozzle: f64) {
        self.leave_piece(above_nozzle);
        self.squeeze = -(above_nozzle - self.stub).max(0.0);
    }

    /// A changer moves the filament's far end.
    pub fn set_tail(&mut self, above_nozzle: f64) {
        if self.loaded {
            self.tail = above_nozzle;
        }
    }

    /// Whether the loaded filament reaches into plastic soft enough to stick to it.
    pub fn is_molten_at(&self, height: f64) -> bool {
        !self.is_frozen() && self.loaded && self.tip() < height
    }

    /// Lets go of filament that the gears have run out backwards. Returns whether they had.
    pub fn let_go(&mut self) -> bool {
        let out = self.loaded && self.tip() > self.cfg.gears_mm + ROUNDING;
        self.loaded &= !out;
        out
    }

    /// Someone pushes new filament in as far as the gears.
    pub fn insert(&mut self, length_mm: f64, stuff: Stuff) {
        self.loaded = true;
        self.stuff = stuff;
        self.tail = self.cfg.gears_mm + length_mm;
        self.squeeze = -(self.cfg.gears_mm - self.stub).max(0.0);
    }

    /// Someone pulls the filament out. Only works once it's clear of the gears.
    pub fn pull_out(&mut self) -> bool {
        if self.loaded && !self.is_gripped() {
            self.loaded = false;
            return true;
        }
        false
    }

    /// The spool ends (or is cut) this far above the nozzle.
    pub fn cut_at(&mut self, above_nozzle: f64) {
        self.tail = self.tail.min(above_nozzle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DT: f64 = 1e-4;

    fn stuff(tool: u8) -> Stuff {
        Stuff { tool, area_mm2: area_mm2(1.75), melt_c: 170.0, reference_c: 245.0 }
    }

    fn hot() -> Filament {
        let mut f = Filament::new(FilamentConfig::default(), stuff(0), DT);
        f.set_temperature(245.0);
        f
    }

    fn feed(f: &mut Filament, mm: f64, mm_s: f64) -> f64 {
        let n = (mm.abs() / mm_s / DT).round() as usize;
        (0..n).map(|_| f.tick(mm / n as f64)).sum()
    }

    #[test]
    fn flow_lags_by_the_pressure_time() {
        let mut f = hot();
        // After one lag at a steady 5 mm/s, flow has reached 1 - 1/e of it.
        feed(&mut f, 5.0 * 0.035, 5.0);
        let rate = f.tick(5.0 * DT) / DT;
        assert!((rate / 5.0 - 0.632).abs() < 0.01, "{rate}");
        feed(&mut f, 5.0, 5.0);
        // The squeeze that pressure advance has to supply: advance x speed.
        assert!((f.squeeze - 0.035 * 5.0).abs() < 1e-3, "{}", f.squeeze);
    }

    #[test]
    fn a_retraction_stops_the_flow_and_undoing_it_restores_it() {
        let mut f = hot();
        feed(&mut f, 5.0, 5.0);
        feed(&mut f, -1.0, 30.0);
        for _ in 0..1000 {
            assert_eq!(f.tick(0.0), 0.0);
        }
        let out = feed(&mut f, 1.0, 30.0);
        assert!(out < 0.2, "{out}");
        assert!((f.fed_mm - f.out_mm - f.squeeze).abs() < 1e-9);
    }

    #[test]
    fn cold_filament_makes_the_gears_slip() {
        let mut f = hot();
        f.set_temperature(100.0);
        assert_eq!(feed(&mut f, 10.0, 5.0), 0.0);
        assert!((f.fed_mm - 1.5).abs() < 1e-9);
        assert!((f.slipped_mm - 8.5).abs() < 1e-9);
        assert_eq!(f.load(), 1.0);
    }

    #[test]
    fn too_much_flow_makes_the_gears_slip() {
        let mut f = hot();
        // 24 mm^3/s is 9.98 mm/s of filament; ask for 20.
        feed(&mut f, 40.0, 20.0);
        let rate = f.tick(20.0 * DT) / DT * area_mm2(1.75);
        assert!((rate - 24.0).abs() < 1e-6, "{rate}");
        assert!(f.slipped_mm > 10.0);
    }

    #[test]
    fn running_out_leaves_a_piece_that_the_next_color_pushes_out() {
        let cfg = FilamentConfig { length_mm: 145.0, ..Default::default() };
        let mut f = Filament::new(cfg, stuff(1), DT);
        f.set_temperature(245.0);
        assert!(f.covers(75.0));
        let out = feed(&mut f, 120.0, 5.0);
        assert!((out - 100.0).abs() < 0.3, "{out}");
        assert!(!f.is_loaded() && !f.covers(75.0) && f.covers(30.0));
        f.insert(1000.0, stuff(2));
        assert_eq!(f.at_nozzle().tool, 1);
        feed(&mut f, 40.0, 5.0);
        assert_eq!(f.at_nozzle().tool, 1);
        feed(&mut f, 10.0, 5.0);
        assert_eq!(f.at_nozzle().tool, 2);
        assert!(f.covers(75.0));
    }

    #[test]
    fn a_tangled_spool_gives_a_little_and_then_nothing() {
        let mut f = hot();
        f.set_tangled(true);
        feed(&mut f, 10.0, 5.0);
        assert!((f.fed_mm - 3.0).abs() < 1e-9 && (f.slipped_mm - 7.0).abs() < 1e-9);
        f.set_tangled(false);
        feed(&mut f, 10.0, 5.0);
        assert!((f.fed_mm - 13.0).abs() < 1e-9);
    }

    #[test]
    fn unloading_ends_when_the_gears_let_go() {
        let mut f = hot();
        assert!(!f.pull_out());
        feed(&mut f, -60.0, 20.0);
        assert!(!f.is_gripped());
        assert!((f.fed_mm + 45.0).abs() < 0.01, "{}", f.fed_mm);
        assert!(f.pull_out() && !f.covers(50.0));
        // Loading again: nothing comes out until it reaches the nozzle.
        f.insert(1000.0, stuff(0));
        assert_eq!(feed(&mut f, 44.9, 25.0), 0.0);
        assert!(feed(&mut f, 25.0, 5.0) > 24.0);
    }
}
