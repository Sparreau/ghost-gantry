//! Contacts with deposited material. All dimensions and tolerances below are GUESS values.
//! Bead endpoints are the top of the line. Open space under a bridge stays open.
use crate::beads::{Bead, BeadStore};
use crate::bed::{HeightMap, NONE};
use crate::EventKind;
use std::collections::{HashMap, HashSet};

type Point = [f64; 3];
const CELL: f64 = 8.0;
const STEP: f64 = 0.10; // mm along the nozzle's path
const DEPTH: f64 = 0.08;
const REPEAT: f64 = 1.2; // tolerate seams and brief crossing paths

#[derive(Default)]
struct Tile {
    top: f64,
    ids: Vec<u32>,
}

#[derive(Default)]
pub(crate) struct Contacts {
    // Only consulted below the highest deposited surface. Most moves are above it.
    tiles: HashMap<[i32; 2], Tile>,
    /// Blobs that fell from the nozzle. It pushes them aside, so they're never struck.
    loose: HashSet<u32>,
    highest: f64,
    radius: f64,
    overlap: f64,
    active: bool,
    clear: f64,
    pub event: Option<EventKind>,
}

fn tile(x: f64) -> i32 {
    (x / CELL).floor() as i32
}

/// Lateral distance from p to the line, and the height of its top there.
fn nearest(b: &Bead, [x, y, _]: Point) -> (f64, f64) {
    let [a, c] = [b.start, b.end].map(|p| p.map(f64::from));
    let (dx, dy) = (c[0] - a[0], c[1] - a[1]);
    let f = (((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy).max(1e-12)).clamp(0.0, 1.0);
    (
        (x - a[0] - f * dx).hypot(y - a[1] - f * dy),
        a[2] + f * (c[2] - a[2]),
    )
}

impl Contacts {
    pub fn add(&mut self, bead: &Bead, number: u32) {
        let [a, b] = [bead.start, bead.end].map(|p| p.map(f64::from));
        self.highest = self.highest.max(a[2]).max(b[2]);
        self.radius = self.radius.max(bead.width_um as f64 / 2000.0);
        // Sample the center line, including both endpoints. The search covers an extra half cell.
        let n = ((a[0] - b[0]).hypot(a[1] - b[1]) / CELL).ceil().max(1.0) as usize;
        for i in 0..=n {
            let at = |k: usize| tile(a[k] + (b[k] - a[k]) * i as f64 / n as f64);
            let cell = self.tiles.entry([at(0), at(1)]).or_default();
            cell.top = cell.top.max(a[2]).max(b[2]);
            let ids = &mut cell.ids;
            if ids.last() != Some(&number) {
                ids.push(number);
            }
        }
    }

    /// Blob `number` fell from the nozzle instead of being pressed onto what's below.
    pub fn add_loose(&mut self, number: u32) {
        self.loose.insert(number);
    }

    pub fn is_loose(&self, number: u32) -> bool {
        self.loose.contains(&number)
    }

    fn strike(&self, store: &BeadStore, p: Point) -> Option<(&'static str, u32)> {
        let z = p[2];
        if self.highest < z + DEPTH {
            return None;
        }
        // GUESS concentric envelopes for the tip, heater block and lower toolhead.
        let reach = if self.highest < z + 2.5 {
            1.5
        } else if self.highest < z + 7.0 {
            7.0
        } else {
            15.0
        };
        let r = reach + self.radius + CELL * 0.5;
        for x in tile(p[0] - r)..=tile(p[0] + r) {
            for y in tile(p[1] - r)..=tile(p[1] + r) {
                let Some(cell) = self.tiles.get(&[x, y]) else {
                    continue;
                };
                if cell.top < z + DEPTH {
                    continue;
                }
                for &number in cell.ids.iter().rev() {
                    let Some(b) = store.get(number as usize) else {
                        continue;
                    };
                    if (b.start[2].max(b.end[2]) as f64) < z + DEPTH {
                        continue;
                    }
                    let (distance, top) = nearest(&b, p);
                    let side = distance - b.width_um as f64 / 2000.0;
                    let dz = top - z;
                    let bottom = dz - b.height_um as f64 / 1000.0;
                    let part = if dz >= DEPTH && bottom < 2.5 && side < (0.25 + 0.5 * dz).min(1.5) {
                        "nozzle struck the print"
                    } else if dz >= 2.5 && bottom < 14.0 && side < 7.0 {
                        "heater block struck the print"
                    } else if dz >= 7.0 && bottom < 35.0 && side < 15.0 {
                        "toolhead struck the print"
                    } else {
                        continue;
                    };
                    return Some((part, number));
                }
            }
        }
        None
    }

    fn occupied(&self, map: &HeightMap, store: &BeadStore, p: Point) -> Option<u32> {
        for number in map.beads(p[0], p[1]) {
            if number == NONE || self.is_loose(number) {
                continue;
            }
            let b = store.get(number as usize)?;
            let (distance, top) = nearest(&b, p);
            // Only the center of a line counts. Adjacent lines normally squeeze together.
            if distance < (b.width_um as f64 * 0.0003).min(0.3) && (top - p[2]).abs() < 0.05 {
                return Some(number);
            }
        }
        None
    }

    pub fn sweep(
        &mut self,
        map: &HeightMap,
        store: &BeadStore,
        a: Point,
        b: Point,
        length: f64,
        printing: bool,
    ) {
        if store.len() == 0 {
            return;
        }
        let steps = (length / STEP).ceil() as usize;
        for i in 1..=steps {
            let p = std::array::from_fn(|j| a[j] + (b[j] - a[j]) * i as f64 / steps as f64);
            let ds = length / steps as f64;
            let same = if printing {
                self.occupied(map, store, p)
            } else {
                None
            };
            self.overlap = if same.is_some() {
                self.overlap + ds
            } else {
                0.0
            };
            let hit = self.strike(store, p).or_else(|| {
                same.filter(|_| self.overlap >= REPEAT)
                    .map(|id| ("extrusion into occupied space", id))
            });
            if let Some((part, bead)) = hit {
                if !self.active {
                    self.event = Some(EventKind::Contact {
                        part,
                        bead,
                        xyz_um: p.map(|x| (1000.0 * x).round() as i32),
                    });
                }
                self.active = true;
                self.clear = 0.0;
            } else {
                self.clear += ds;
                if self.clear > 0.5 {
                    self.active = false;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bed::Bed;
    use crate::config::BedConfig;

    #[test]
    fn collision_cases() {
        let bed = Bed::new(BedConfig::default());
        let mut map = HeightMap::new(&BedConfig::default(), 0.25);
        let mut store = BeadStore::new();
        let mut hits = Contacts::default();
        let line = Bead {
            start: [10.0, 20.0, 10.0],
            end: [40.0, 20.0, 10.0],
            width_um: 450,
            height_um: 200,
            ..Bead::default()
        };
        map.paint(
            line.start.map(f64::from),
            line.end.map(f64::from),
            0.45,
            0,
            0.2,
        );
        hits.add(&line, 0);
        store.push(line);
        assert!(map.top(&bed, 20.0, 20.0).is_some());
        let mut go = |y, z, printing| {
            hits.sweep(&map, &store, [20., y, z], [30., y, z], 10., printing);
            hits.event.take().map(|e| match e {
                EventKind::Contact { part, .. } => part,
                _ => unreachable!(),
            })
        };
        assert_eq!(go(20., 10.2, true), None);
        assert_eq!(go(20.4, 10., true), None);
        assert_eq!(go(20., 10., false), None);
        assert_eq!(go(20., 10., true), Some("extrusion into occupied space"));
        assert_eq!(go(20., 10., true), None);
        assert_eq!(go(20., 11., false), None);
        assert_eq!(go(20., 9.8, false), Some("nozzle struck the print"));
        assert_eq!(go(20., 11., false), None);
        assert_eq!(go(26., 6., false), Some("heater block struck the print"));
        assert_eq!(go(20., 11., false), None);
        assert_eq!(go(33., 1., false), Some("toolhead struck the print"));
        assert_eq!(go(36., 1., false), None);
        hits.sweep(&map, &store, [25., 10., 9.8], [25., 30., 9.8], 20., false);
        assert!(hits.event.is_some(), "a fast crossing cannot skip a wall");
    }
}
