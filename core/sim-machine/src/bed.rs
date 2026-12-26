//! The plate's surface, and a map of how high the print has grown over it.

use crate::config::BedConfig;

pub struct Bed {
    cfg: BedConfig,
}

impl Bed {
    pub fn new(cfg: BedConfig) -> Self {
        Self { cfg }
    }

    /// Height of the bare plate, or `None` beside it.
    pub fn height(&self, x: f64, y: f64) -> Option<f64> {
        let (min, max) = (self.cfg.min, self.cfg.max);
        if x < min[0] || x > max[0] || y < min[1] || y > max[1] {
            return None;
        }
        let mut z = 0.0;
        if self.cfg.bowl_mm != 0.0 {
            let u = 2.0 * (x - min[0]) / (max[0] - min[0]) - 1.0;
            let v = 2.0 * (y - min[1]) / (max[1] - min[1]) - 1.0;
            z += self.cfg.bowl_mm * (u * u + v * v);
        }
        if let Some(m) = &self.cfg.mesh {
            let (rows, cols) = (m.points.len(), m.points[0].len());
            let cell = |p: f64, lo: f64, hi: f64, n: usize| {
                let f = ((p - lo) / (hi - lo) * (n - 1) as f64).clamp(0.0, (n - 1) as f64);
                let i = (f as usize).min(n - 2);
                (i, f - i as f64)
            };
            let (c, fx) = cell(x, m.min[0], m.max[0], cols);
            let (r, fy) = cell(y, m.min[1], m.max[1], rows);
            let lerp = |a: f64, b: f64, f: f64| a + (b - a) * f;
            let front = lerp(m.points[r][c], m.points[r][c + 1], fx);
            let back = lerp(m.points[r + 1][c], m.points[r + 1][c + 1], fx);
            z += m.scale * lerp(front, back, fy);
        }
        Some(z)
    }
}

/// Top of whatever has been printed, on a grid over the plate.
pub struct HeightMap {
    min: [f64; 2],
    per_mm: f64,
    nx: usize,
    ny: usize,
    cells: Vec<Cell>,
}

#[derive(Clone, Copy)]
struct Cell {
    top: f32,
    /// Numbers of the bead on top, and of the one it lies on.
    beads: [u32; 2],
}

/// No bead.
pub const NONE: u32 = u32::MAX;
const EMPTY: Cell = Cell { top: f32::NEG_INFINITY, beads: [NONE; 2] };

impl HeightMap {
    pub fn new(bed: &BedConfig, cell_mm: f64) -> Self {
        let nx = ((bed.max[0] - bed.min[0]) / cell_mm).ceil() as usize;
        let ny = ((bed.max[1] - bed.min[1]) / cell_mm).ceil() as usize;
        Self { min: bed.min, per_mm: 1.0 / cell_mm, nx, ny, cells: vec![EMPTY; nx * ny] }
    }

    pub fn clear(&mut self) {
        self.cells.fill(EMPTY);
    }

    /// Highest thing under a point: print or bare plate. `None` beside the plate.
    pub fn top(&self, bed: &Bed, x: f64, y: f64) -> Option<f64> {
        Some(bed.height(x, y)?.max(self.printed(x, y) as f64))
    }

    /// Top of the print there, or minus infinity where there's none.
    pub fn printed(&self, x: f64, y: f64) -> f32 {
        self.cell(x, y).top
    }

    /// Numbers of the bead on top there and of the one below it, or `NONE`.
    pub fn beads(&self, x: f64, y: f64) -> [u32; 2] {
        self.cell(x, y).beads
    }

    fn cell(&self, x: f64, y: f64) -> &Cell {
        let i = ((x - self.min[0]) * self.per_mm) as usize;
        let j = ((y - self.min[1]) * self.per_mm) as usize;
        &self.cells[j.min(self.ny - 1) * self.nx + i.min(self.nx - 1)]
    }

    /// Raises every cell whose center is within half a width of the line. This is bead number
    /// `bead`; what's more than half a `layer` lower is under it, not beside it.
    pub fn paint(&mut self, a: [f64; 3], b: [f64; 3], width: f64, bead: u32, layer: f64) {
        // Work in cells, with cell centers on whole numbers.
        let cell = |p: [f64; 3]| {
            [(p[0] - self.min[0]) * self.per_mm - 0.5, (p[1] - self.min[1]) * self.per_mm - 0.5]
        };
        let (pa, pb) = (cell(a), cell(b));
        let r = (0.5 * width * self.per_mm).max(0.5);
        let d = [pb[0] - pa[0], pb[1] - pa[1]];
        let len2 = d[0] * d[0] + d[1] * d[1];
        // Walk along the longer direction and paint a short span across it.
        let (m, n) = if d[0].abs() >= d[1].abs() { (0, 1) } else { (1, 0) };
        let (lo, hi) = (pa[m].min(pb[m]) - r, pa[m].max(pb[m]) + r);
        let slope = if d[m] != 0.0 { d[n] / d[m] } else { 0.0 };
        let half = r * (1.0 + slope * slope).sqrt();
        let size = [self.nx, self.ny];
        let whole = |v: f64, n: usize| v.clamp(0.0, (n - 1) as f64) as usize;
        if hi < 0.0 || lo > (size[m] - 1) as f64 {
            return;
        }
        for i in whole(lo.ceil(), size[m])..=whole(hi, size[m]) {
            let along = (i as f64).clamp(pa[m].min(pb[m]), pa[m].max(pb[m]));
            let mid = pa[n] + (along - pa[m]) * slope;
            if mid + half < 0.0 || mid - half > (size[n] - 1) as f64 {
                continue;
            }
            for j in whole((mid - half).ceil(), size[n])..=whole(mid + half, size[n]) {
                let mut c = [0.0; 2];
                c[m] = i as f64;
                c[n] = j as f64;
                let e = [c[0] - pa[0], c[1] - pa[1]];
                let f = if len2 > 0.0 {
                    ((e[0] * d[0] + e[1] * d[1]) / len2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let off = [e[0] - f * d[0], e[1] - f * d[1]];
                if off[0] * off[0] + off[1] * off[1] > r * r {
                    continue;
                }
                let k = if m == 0 { j * self.nx + i } else { i * self.nx + j };
                let z = (a[2] + f * (b[2] - a[2])) as f32;
                let cell = &mut self.cells[k];
                if z > cell.top {
                    if z - cell.top > 0.5 * layer as f32 {
                        cell.beads[1] = cell.beads[0];
                    }
                    (cell.top, cell.beads[0]) = (z, bead);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::BedMesh;

    #[test]
    fn mesh_is_met_at_its_points_and_between() {
        let mesh = BedMesh {
            min: [0.0, 0.0],
            max: [100.0, 200.0],
            points: vec![vec![0.0, 0.1], vec![0.2, 0.3]],
            scale: 1.0,
        };
        let bed = Bed::new(BedConfig {
            min: [0.0, 0.0],
            max: [100.0, 200.0],
            mesh: Some(mesh),
            ..Default::default()
        });
        let at = |x, y| bed.height(x, y).unwrap();
        assert!((at(100.0, 0.0) - 0.1).abs() < 1e-12); // right front
        assert!((at(0.0, 200.0) - 0.2).abs() < 1e-12); // left back
        assert!((at(50.0, 100.0) - 0.15).abs() < 1e-12);
        assert!(bed.height(-1.0, 5.0).is_none());
    }

    #[test]
    fn paint_covers_the_line_and_nothing_else() {
        let cfg = BedConfig { min: [0.0, 0.0], max: [50.0, 50.0], ..Default::default() };
        let bed = Bed::new(cfg.clone());
        for (a, b) in [
            ([5.0, 5.0, 0.2], [40.0, 5.0, 0.2]),
            ([5.0, 40.0, 0.2], [5.0, 5.0, 0.2]),
            ([5.0, 5.0, 0.2], [30.0, 42.0, 0.2]),
        ] {
            let mut map = HeightMap::new(&cfg, 0.25);
            map.paint(a, b, 0.45, 0, 0.2);
            for i in 0..200 {
                for j in 0..200 {
                    let (x, y) = (i as f64 * 0.25 + 0.125, j as f64 * 0.25 + 0.125);
                    let d = [b[0] - a[0], b[1] - a[1]];
                    let f = (((x - a[0]) * d[0] + (y - a[1]) * d[1])
                        / (d[0] * d[0] + d[1] * d[1]))
                        .clamp(0.0, 1.0);
                    let off = (x - a[0] - f * d[0]).hypot(y - a[1] - f * d[1]);
                    let painted = map.top(&bed, x, y).unwrap() > 0.1;
                    assert_eq!(painted, off <= 0.225 + 1e-9, "{x} {y} is {off} from the line");
                }
            }
        }
    }

    #[test]
    fn a_cell_knows_its_two_latest_beads() {
        let cfg = BedConfig { min: [0.0, 0.0], max: [50.0, 50.0], ..Default::default() };
        let mut map = HeightMap::new(&cfg, 0.25);
        let mut lay = |bead, z| map.paint([5.0, 5.0, z], [40.0, 5.0, z], 0.45, bead, 0.2);
        lay(3, 0.2);
        lay(7, 0.4);
        // Beside it in the same layer, a hair higher: what's below stays the same.
        lay(8, 0.41);
        assert_eq!(map.beads(20.0, 5.0), [8, 3]);
        assert_eq!(map.beads(20.0, 9.0), [NONE; 2]);
        map.clear();
        assert_eq!(map.beads(20.0, 5.0), [NONE; 2]);
    }
}
