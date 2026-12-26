//! A print that has come off the bed. Beads stay where they were laid *on the print*; this says
//! where the print is.

use crate::beads::{kind, BeadSnapshot};
use crate::heat::gaussian;
use serde::Serialize;

type P3 = [f64; 3];

/// Soft plastic drags the print along for about this far, then lets go for about this long.
/// Guesses, and each time is different.
const DRAG_MM: f64 = 5.0;
const FREE_MM: f64 = 30.0;
const SPREAD: f64 = 0.6;
/// Beads looked at to find out where the print is and how big.
const LOOKED_AT: usize = 20_000;

/// Where the print is now: beads from number `from` on, turned about the printer's origin by
/// `turn` radians counterclockwise, and then moved by `x` and `y` mm.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Moved {
    pub from: usize,
    pub x: f64,
    pub y: f64,
    pub turn: f64,
}

pub struct Slide {
    from: usize,
    turn: f64,
    /// Middle of the print: where it was laid, and where it is.
    laid: [f64; 2],
    at: [f64; 2],
    /// Square of the print's resistance to turning over that to sliding, in mm^2.
    turning: f64,
    /// Where the nozzle was.
    last: [f64; 2],
    dragging: bool,
    /// Path until that changes.
    left_mm: f64,
    key: u64,
}

impl Slide {
    pub fn new(beads: &BeadSnapshot, nozzle: P3, seed: u64) -> Self {
        let beside = |k: u8| matches!(k, kind::PURGE | kind::SKIRT | kind::STRING);
        let from = beads.iter().position(|b| !beside(b.kind)).unwrap_or(0);
        let step = (beads.len() - from).div_ceil(LOOKED_AT).max(1);
        let middle = |i: usize| {
            let b = beads.get(i).expect("within the list");
            [0, 1].map(|k| 0.5 * (b.start[k] + b.end[k]) as f64)
        };
        let all = || (from..beads.len()).step_by(step).map(middle);
        let n = all().count().max(1) as f64;
        let laid = all().fold([0.0; 2], |a, p| [a[0] + p[0] / n, a[1] + p[1] / n]);
        let spread = all().map(|p| (p[0] - laid[0]).powi(2) + (p[1] - laid[1]).powi(2)).sum::<f64>() / n;
        let mut s = Self {
            from,
            turn: 0.0,
            laid,
            at: laid,
            // For an even disk, 2/3 of its radius; its radius is what gives this spread.
            turning: (8.0 / 9.0 * spread).max(1.0),
            last: [nozzle[0], nozzle[1]],
            dragging: true,
            left_mm: 0.0,
            key: seed ^ (0xfd << 56),
        };
        s.left_mm = s.about(DRAG_MM);
        s
    }

    fn about(&mut self, mm: f64) -> f64 {
        self.key += 1;
        mm * (SPREAD * gaussian(self.key)).exp()
    }

    /// The nozzle is at `p`. If it's `stuck` to the print, the print may come along. Returns where
    /// the nozzle is on the print.
    pub fn follow(&mut self, p: P3, stuck: bool) -> P3 {
        let d = [p[0] - self.last[0], p[1] - self.last[1]];
        if stuck {
            if self.dragging {
                self.drag(d);
            }
            self.left_mm -= d[0].hypot(d[1]);
            if self.left_mm <= 0.0 {
                self.dragging = !self.dragging;
                self.left_mm = self.about(if self.dragging { DRAG_MM } else { FREE_MM });
            }
        }
        self.last = [p[0], p[1]];
        let (sin, cos) = self.turn.sin_cos();
        let r = [p[0] - self.at[0], p[1] - self.at[1]];
        [
            self.laid[0] + cos * r[0] + sin * r[1],
            self.laid[1] - sin * r[0] + cos * r[1],
            p[2],
        ]
    }

    /// The point under the nozzle goes with it. How the rest follows is Lynch and Mason's rule for
    /// pushing something flat across a table.
    fn drag(&mut self, d: [f64; 2]) {
        let [x, y] = [self.last[0] - self.at[0], self.last[1] - self.at[1]];
        let c2 = self.turning;
        let all = c2 + x * x + y * y;
        let v = [
            ((c2 + x * x) * d[0] + x * y * d[1]) / all,
            (x * y * d[0] + (c2 + y * y) * d[1]) / all,
        ];
        self.turn += (x * v[1] - y * v[0]) / c2;
        self.at = [self.at[0] + v[0], self.at[1] + v[1]];
    }

    pub fn moved(&self) -> Moved {
        let (sin, cos) = self.turn.sin_cos();
        let [x, y] = self.laid;
        Moved {
            from: self.from,
            x: self.at[0] - (cos * x - sin * y),
            y: self.at[1] - (sin * x + cos * y),
            turn: self.turn,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::beads::{Bead, BeadStore};

    /// A square of lines, 40 mm wide, around 100, 100.
    fn square() -> Slide {
        let mut store = BeadStore::new();
        store.push(Bead { start: [5.0, 5.0, 0.2], end: [80.0, 5.0, 0.2], kind: kind::PURGE, ..Bead::default() });
        for i in 0..=80 {
            let y = 80.0 + 0.5 * i as f32;
            store.push(Bead { start: [80.0, y, 0.2], end: [120.0, y, 0.2], ..Bead::default() });
        }
        Slide::new(&store.reader().snapshot(), [120.0, 100.0, 0.4], 1)
    }

    #[test]
    fn the_print_follows_the_nozzle_and_turns_with_it() {
        let mut s = square();
        assert_eq!(s.moved(), Moved { from: 1, x: 0.0, y: 0.0, turn: 0.0 });
        s.left_mm = 100.0;
        // Pushed sideways at its edge.
        for i in 0..=400 {
            let on = s.follow([120.0, 100.0 + 0.01 * i as f64, 0.4], true);
            assert!((on[0] - 120.0).hypot(on[1] - 100.0) < 0.02, "the nozzle slid to {on:?}");
        }
        let m = s.moved();
        assert!(m.turn > 0.05 && s.at[1] > 100.5 && s.at[1] < 103.0, "{m:?} {:?}", s.at);
        // The place on the print, put where `moved` says, is under the nozzle.
        let on = s.follow([130.0, 90.0, 0.4], false);
        let (sin, cos) = m.turn.sin_cos();
        let back = [cos * on[0] - sin * on[1] + m.x, sin * on[0] + cos * on[1] + m.y];
        assert!((back[0] - 130.0).hypot(back[1] - 90.0) < 1e-9, "{back:?}");
        // Not stuck: it stayed.
        assert_eq!(s.moved(), m);
    }

    #[test]
    fn it_lets_go_and_sticks_again() {
        let mut s = square();
        let mut changes = 0;
        let mut was = s.dragging;
        for i in 0..100_000 {
            let a = 0.0005 * i as f64;
            s.follow([100.0 + 15.0 * a.cos(), 100.0 + 15.0 * a.sin(), 0.4], true);
            changes += (s.dragging != was) as u32;
            was = s.dragging;
        }
        assert!((20..80).contains(&changes), "{changes} in 750 mm");
    }
}
