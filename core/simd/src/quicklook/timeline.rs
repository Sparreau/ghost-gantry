//! Where the nozzle was at each moment, in as few rows as keep it right.

/// How far a straight line between two rows may be from the real path, in mm, and the longest time
/// between two.
pub const WITHIN_MM: f64 = 0.05;
pub const EVERY_S: f64 = 1.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Row {
    pub t: f64,
    /// Byte of the file that the toolhead has reached.
    pub file: u32,
    /// Beads finished.
    pub beads: u32,
    /// X, Y and Z of the nozzle, and filament fed by the extruder's motor, all in mm.
    pub at: [f64; 4],
}

/// Drops every row that a straight line between its neighbors already gives.
pub struct Timeline {
    from: Row,
    last: Row,
    /// The slowest and fastest that a line from `from` can go and stay within reach of every row
    /// since.
    low: [f64; 4],
    high: [f64; 4],
}

impl Timeline {
    /// The first row must be kept by the caller.
    pub fn new(first: Row) -> Timeline {
        let (low, high) = ([f64::NEG_INFINITY; 4], [f64::INFINITY; 4]);
        Timeline { from: first, last: first, low, high }
    }

    /// Takes the next row. Returns the one before it, if that has to be kept.
    #[inline]
    pub fn add(&mut self, row: Row) -> Option<Row> {
        let mut keep = None;
        let speed = |from: &Row, i: usize, off: f64| (row.at[i] + off - from.at[i]) / (row.t - from.t);
        let fits = row.t - self.from.t <= EVERY_S
            && (0..4).all(|i| {
                let v = speed(&self.from, i, 0.0);
                self.low[i] <= v && v <= self.high[i]
            });
        if !fits && self.last.t > self.from.t {
            keep = Some(self.last);
            *self = Timeline::new(self.last);
        }
        for i in 0..4 {
            self.low[i] = self.low[i].max(speed(&self.from, i, -WITHIN_MM));
            self.high[i] = self.high[i].min(speed(&self.from, i, WITHIN_MM));
        }
        self.last = row;
        keep
    }

    pub fn last(&self) -> Row {
        self.last
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rows kept out of a path, and the farthest that blending them is from it.
    fn thin(path: impl Fn(f64) -> [f64; 4], seconds: f64) -> (Vec<Row>, f64) {
        let row = |i: usize| {
            let t = i as f64 * 0.002;
            Row { t, at: path(t), ..Row::default() }
        };
        let n = (seconds / 0.002) as usize;
        let mut line = Timeline::new(row(0));
        let mut kept = vec![row(0)];
        kept.extend((1..=n).filter_map(|i| line.add(row(i))));
        kept.push(line.last());
        let mut worst: f64 = 0.0;
        for r in (0..=n).map(row) {
            let k = kept.partition_point(|k| k.t < r.t).max(1);
            let (a, b) = (kept[k - 1], kept[k]);
            let f = (r.t - a.t) / (b.t - a.t);
            for i in 0..4 {
                worst = worst.max((a.at[i] + (b.at[i] - a.at[i]) * f - r.at[i]).abs());
            }
        }
        (kept, worst)
    }

    #[test]
    fn a_straight_line_needs_one_row_a_second() {
        let (kept, worst) = thin(|t| [100.0 * t, 3.0, 0.2, 2.0 * t], 10.0);
        assert!((11..=12).contains(&kept.len()), "{}", kept.len());
        assert!(worst < 1e-9);
    }

    #[test]
    fn curves_and_corners_stay_within_reach() {
        let circle = |t: f64| [20.0 * (5.0 * t).cos(), 20.0 * (5.0 * t).sin(), 0.2, t];
        let (kept, worst) = thin(circle, 10.0);
        assert!(worst <= WITHIN_MM + 1e-9 && kept.len() < 500, "{worst} {}", kept.len());
        let zigzag = |t: f64| [(t * 7.0 % 2.0 - 1.0).abs() * 30.0, t, 0.2, 0.0];
        let (kept, worst) = thin(zigzag, 10.0);
        assert!(worst <= WITHIN_MM + 1e-9 && kept.len() < 160, "{worst} {}", kept.len());
    }

    #[test]
    fn a_jump_takes_no_longer_than_one_step() {
        let (kept, worst) = thin(|t| [if t < 0.5 { 0.0 } else { 200.0 }, 0.0, 0.0, 0.0], 2.0);
        assert!(worst < 1e-9 && kept.len() <= 6, "{worst} {kept:?}");
    }
}
