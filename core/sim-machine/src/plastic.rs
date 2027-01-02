//! Turns the nozzle's path and flow into beads.

use crate::beads::{kind, section_mm2, Bead, BeadReader, BeadStore};
use crate::bed::{Bed, HeightMap, NONE};
use crate::config::BeadConfig;
use crate::slide::{Moved, Slide};
use crate::soft::Soft;
use std::collections::VecDeque;
use std::f64::consts::{FRAC_PI_4, PI};

type P3 = [f64; 3];

/// The nozzle's path is sampled about this often.
const SAMPLE_MM: f64 = 0.03;
/// Flow is averaged over about this much path before deciding whether it changed.
const FLOW_WINDOW_MM: f64 = 0.3;
/// Flow has to stay changed for this long to start a new bead. Shorter bulges, like the ones in
/// corners, spread along the line as real plastic does.
const CHANGED_MM: f64 = 0.6;
/// Thinner than this and the plastic stays on the nozzle.
const MIN_SECTION_MM2: f64 = 0.004;
/// Thinner than this and it's a string.
const STRING_MM2: f64 = 0.025;
/// Plastic that comes out while the nozzle stands still, beyond which it's a blob.
const BLOB_MM3: f64 = 0.15;
const BIGGEST_BLOB_MM3: f64 = 50.0;
/// A drop smaller than this hangs from the nozzle instead of falling.
const HANGING_MM3: f64 = 1.0;
/// A bead shorter than this and much fatter than the line it's in passes the extra plastic on
/// to the next one. It would otherwise show as a wart on every sharp corner.
const WART_MM: f64 = 0.3;
const WART: f64 = 1.3;
/// A bead at least this long, level and not in the air shows how thick the layers are. Shorter ones
/// can lie on their own layer, and one that's far too thin is wide enough to mislead the next.
const LAYER_MM: f64 = 1.0;
/// A string shorter than this just smears into the next bead.
const MIN_STRING_MM: f64 = 1.0;
/// A nozzle can't spread a bead wider than this. More plastic climbs its sides.
const MAX_WIDTH_MM: f64 = 3.0;
/// Seconds without moving or flowing after which a bead is finished, and a thread has snapped.
const FINISH_S: f64 = 0.25;

/// A move without plastic draws a thread if it's this long and enough has seeped out. Less just
/// smears into the next line. A thread thinner than this can't be seen.
const MIN_THREAD_MM: f64 = 3.0;
const MIN_THREAD_MM3: f64 = 0.02;
const MIN_THREAD_WIDTH_MM: f64 = 0.05;
/// A longer one is drawn as three beads, with these shares of the plastic, and hangs a little.
const LONG_THREAD_MM: f64 = 10.0;
const THREAD_SHARES: [f64; 3] = [0.5, 0.3, 0.2];
const THREAD_SLACK: f64 = 0.02;
const MOST_SLACK_MM: f64 = 1.0;
/// It snaps if the nozzle ends up this much higher or lower.
const THREAD_CLIMB_MM: f64 = 2.0;

/// Something to rest on, within this many strands' thickness below the nozzle, holds a line up.
const TOUCHING: f64 = 1.15;
/// How often to work out how much of a line's width rests on the lines below that run its way,
/// which are the ones less than 30 degrees off. At that angle the share changes by about 1 in a
/// mm, so a line that rests well needs no look for up to `FEEL_WELL_MM` more, and one with nothing
/// below for `FEEL_AIR_MM`, unless what's under the nozzle's middle changes.
const FEEL_MM: f64 = 0.1;
const FEEL_WELL_MM: f64 = 0.4;
const FEEL_AIR_MM: f64 = 0.2;
const SAME_WAY: f64 = 0.87;
/// With this share of its width resting, a line is as good as any: the usual rule that walls are
/// fine up to about 45 degrees. With less it droops and gets rounder, bit by bit. It's a strand once
/// it has passed the edge of the line below by `CLINGS`, also a share of its width. Until then the
/// nozzle still presses it against that one. Up to `REACH` past the edge it hangs from that line,
/// as from a neighbor. All three are judgments, not measurements.
const ENOUGH: f64 = 0.5;
const CLINGS: f64 = 0.2;
const REACH: f64 = 0.4;
/// A shorter gap, or a smaller sag, isn't worth working out. Where part of a line rests, smaller
/// ones count too, or it would show where they begin.
const MIN_AIR_MM: f64 = 2.0;
const MIN_SAG_MM: f64 = 0.04;
const MIN_DROOP_MM: f64 = 0.01;
/// This close to a line's end counts as the end. Where one goes on from another, that one's own end
/// hides what's below for up to `OWN_MM`.
const END_MM: f64 = 0.05;
const OWN_MM: f64 = 0.45;
/// How often to look for a neighbor beside a line in the air, and how far to the side, in strands.
const LOOK_ASIDE_MM: f64 = 0.25;
const ASIDE: f64 = 1.2;
/// A line with a neighbor beside it hangs from that one, and sags as if across a gap this long.
const BESIDE_MM: f64 = 3.0;
/// A sagging line is drawn as straight pieces this close to its curve.
const CURVE_MM: f64 = 0.04;
/// The nozzle's height is remembered for this many of the latest sagging beads.
const SAGGED_KEPT: usize = 16384;

/// Where the plastic that left the nozzle went, in mm^3.
#[derive(Clone, Copy, Debug, Default)]
pub struct Plastic {
    pub extruded: f64,
    pub in_beads: f64,
    /// The open bead, and drops hanging from the nozzle.
    pub held: f64,
}

/// What leaves the nozzle in a tick.
#[derive(Clone, Copy)]
pub struct Flow {
    pub mm3: f64,
    /// Empty space above the nozzle: what a retraction holds back.
    pub gap_mm3: f64,
    pub temp_c: f64,
    pub tool: u8,
}

/// A move without plastic, from the end of the latest bead.
struct Travel {
    from: P3,
    path: f64,
    seeped: f64,
}

/// A line's end that hangs in the air: the next one may go on from there.
struct Loose {
    at: P3,
    /// Path since something held it up, and how far it has sagged here.
    run: f64,
    drop: f64,
}

/// A bead that sags, and how high the nozzle was at both ends.
struct Sagged {
    number: usize,
    asked: [f32; 2],
    /// Only its edge sinks. The rest lies on the line below, and holds the next one up.
    leans: bool,
}

/// How the latest line lay, for one that goes on from its end without anything to tell by.
#[derive(Clone, Copy, Default)]
struct Latest {
    end: P3,
    round: f64,
}

/// How a line hangs: how far below the nozzle's path its ends and middle are, and the part that's
/// in the air, as fractions of its length.
struct Sag {
    ends: [f64; 2],
    /// Its start is where the last line's end hangs.
    goes_on: bool,
    middle: f64,
    air: [f64; 2],
}

/// How a line lies on those below that run its way: the share of its width that rests on them, or
/// less than 0 if it's just past their edge, and how far below the nozzle they are.
#[derive(Clone, Copy)]
struct Rest {
    share: f64,
    gap: f64,
}

/// A bit of the line that's being laid: where, which way, how much plastic, and how thick that is
/// as a strand.
struct Line {
    at: P3,
    along: [f64; 2],
    section: f64,
    strand: f64,
}

struct Open {
    start: P3,
    end: P3,
    volume: f64,
    /// Part of the volume that was a drop on the nozzle, not flow.
    drop: f64,
    path: f64,
    /// Path over which the flow has been different from the average.
    changed: f64,
    /// Direction of the first bit, and the slopes from the start that keep every sample within
    /// tolerance of the line: sideways, then up.
    along: Option<[f64; 2]>,
    side: [f64; 2],
    up: [f64; 2],
    /// Path with the layer below close enough to touch, its average gap, and how many separate
    /// stretches there were with enough of it.
    held_mm: f64,
    gap_sum: f64,
    supports: u32,
    on_support: bool,
    loose_mm: f64,
    loose_gap: f64,
    /// How it rests, whether anything touched it then, and path until the next look.
    rest: Option<Rest>,
    touched: bool,
    feel_in: f64,
    /// How free that leaves it, and how round, 0 to 1.
    free: f64,
    round: f64,
    /// Path with too little to rest on, or nothing. With each bit counted by how free it hangs, 0
    /// to 1, and by how round that makes it.
    hung_mm: f64,
    /// The part of it that leans on a line below.
    leans_mm: f64,
    free_sum: f64,
    round_sum: f64,
    /// The longest stretch like that, and where the one it's in now began, as lengths of path.
    air: [f64; 2],
    air_from: Option<f64>,
    /// The part of `hung_mm` with a neighbor beside it, how far that one is below on average and at
    /// least, and path since the latest look.
    beside_mm: f64,
    beside_sum: f64,
    beside_least: f64,
    not_looked: f64,
    temp_sum: f64,
}

impl Open {
    fn new(start: P3) -> Self {
        Self {
            start,
            end: start,
            volume: 0.0,
            drop: 0.0,
            path: 0.0,
            changed: 0.0,
            along: None,
            side: [f64::NEG_INFINITY, f64::INFINITY],
            up: [f64::NEG_INFINITY, f64::INFINITY],
            held_mm: 0.0,
            gap_sum: 0.0,
            supports: 0,
            on_support: false,
            loose_mm: 0.0,
            loose_gap: f64::INFINITY,
            rest: None,
            touched: false,
            feel_in: 0.0,
            free: 0.0,
            round: 0.0,
            hung_mm: 0.0,
            leans_mm: 0.0,
            free_sum: 0.0,
            round_sum: 0.0,
            air: [0.0; 2],
            air_from: None,
            beside_mm: 0.0,
            beside_sum: 0.0,
            beside_least: f64::INFINITY,
            not_looked: 0.0,
            temp_sum: 0.0,
        }
    }

    /// Whether it only ever ran over its own layer.
    fn over_itself(&self) -> bool {
        self.held_mm + self.loose_mm == 0.0
    }

    /// Height of the parts that lie on something with enough of their width.
    fn flat_mm(&self, strand: f64) -> f64 {
        (self.gap_sum / self.held_mm).max(0.03).min(strand)
    }

    /// Extends the line to `p` if every point so far stays within tolerance of it.
    fn reach(&mut self, p: P3, cfg: &BeadConfig) -> bool {
        let d = [p[0] - self.start[0], p[1] - self.start[1], p[2] - self.start[2]];
        let Some(u) = self.along else {
            let far = d[0].hypot(d[1]);
            if far > 2.5 * cfg.path_tolerance_mm {
                self.along = Some([d[0] / far, d[1] / far]);
                self.side = [-cfg.path_tolerance_mm / far, cfg.path_tolerance_mm / far];
                let up = d[2] / far;
                let t = cfg.height_tolerance_mm / far;
                self.up = [up - t, up + t];
            } else if d[2].abs() > cfg.height_tolerance_mm {
                return false;
            }
            return true;
        };
        let far = d[0] * u[0] + d[1] * u[1];
        if far <= 0.0 {
            return false;
        }
        let side = (d[1] * u[0] - d[0] * u[1]) / far;
        let up = d[2] / far;
        let inside = |s: f64, r: [f64; 2]| s >= r[0] && s <= r[1];
        if !inside(side, self.side) || !inside(up, self.up) {
            return false;
        }
        let narrow = |r: &mut [f64; 2], s: f64, tol: f64| {
            r[0] = r[0].max(s - tol / far);
            r[1] = r[1].min(s + tol / far);
        };
        narrow(&mut self.side, side, cfg.path_tolerance_mm);
        narrow(&mut self.up, up, cfg.height_tolerance_mm);
        true
    }
}

pub struct Layers {
    cfg: BeadConfig,
    map: HeightMap,
    store: BeadStore,
    pub(crate) contacts: crate::collision::Contacts,
    last: P3,
    /// Plastic out since the last sample.
    pending: f64,
    /// Cross-section now, averaged over a short path.
    section: f64,
    open: Option<Open>,
    /// Plastic stuck to the nozzle, too little to lay.
    drop: f64,
    layer: f64,
    /// Cross-section of the latest bead that was longer than a wart.
    body: f64,
    /// Whether the latest bead passed plastic on.
    passed: bool,
    still_s: f64,
    temp_c: f64,
    tool: u8,
    total: Plastic,
    /// None if plastic shall do only what it's told.
    soft: Option<Soft>,
    travel: Option<Travel>,
    /// Plastic that a thread took from the next line: it has seeped out, so it's missing there.
    owed: f64,
    loose_end: Option<Loose>,
    latest: Latest,
    /// The latest beads that sag, in order.
    sagged: VecDeque<Sagged>,
    /// The print shall come off the bed, and if it has: where it is.
    unstuck: bool,
    slide: Option<Slide>,
    /// Soft plastic joins the nozzle to the print, not just to the bed.
    on_print: bool,
    seed: u64,
}

fn between(a: P3, b: P3, f: f64) -> P3 {
    std::array::from_fn(|i| a[i] + (b[i] - a[i]) * f)
}

fn strand_mm(section: f64) -> f64 {
    (section / FRAC_PI_4).sqrt()
}

/// Width of a squeezed line, a rectangle with half-round sides, with this cross-section.
fn width_mm(section: f64, height: f64) -> f64 {
    section / height + height * (1.0 - FRAC_PI_4)
}

fn distance(a: P3, b: P3) -> f64 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt()
}

/// Height of a bead with this cross-section and width: `section_mm2` the other way round.
fn height_mm(section: f64, width: f64) -> f64 {
    let a = 1.0 - FRAC_PI_4;
    (width - (width * width - 4.0 * a * section).max(0.0).sqrt()) / (2.0 * a)
}

fn single(p: P3) -> [f32; 3] {
    p.map(|v| v as f32)
}

fn thousandths(v: f64, scale: f64) -> u16 {
    (v * scale).round().clamp(0.0, u16::MAX as f64) as u16
}

impl Layers {
    pub fn new(cfg: BeadConfig, map: HeightMap, start: P3, soft: Option<Soft>, seed: u64) -> Self {
        Self {
            cfg,
            map,
            store: BeadStore::new(),
            contacts: Default::default(),
            last: start,
            pending: 0.0,
            section: 0.0,
            open: None,
            drop: 0.0,
            layer: 0.2,
            body: 0.0,
            passed: false,
            still_s: 0.0,
            temp_c: 0.0,
            tool: 0,
            total: Plastic::default(),
            soft,
            travel: None,
            owed: 0.0,
            loose_end: None,
            latest: Latest::default(),
            sagged: VecDeque::new(),
            unstuck: false,
            slide: None,
            on_print: false,
            seed,
        }
    }

    /// The nozzle's plastic and the air around the print have changed.
    pub fn set_air(&mut self, thick: f64, nozzle_c: f64, fan: f64, air_c: f64) {
        if let Some(s) = &mut self.soft {
            s.set_air(thick, nozzle_c, fan, air_c);
        }
    }

    /// Let the print come off the bed, or make it stick again where it is.
    pub fn set_unstuck(&mut self, on: bool) {
        self.unstuck = on;
    }

    /// Where the print is, if it has come off the bed.
    pub fn moved(&self) -> Option<Moved> {
        self.slide.as_ref().map(Slide::moved)
    }

    pub fn reader(&self) -> BeadReader {
        self.store.reader()
    }

    pub fn count(&self) -> usize {
        self.store.len()
    }

    pub fn set_kind(&mut self, i: usize, kind: u8) {
        self.store.set_kind(i, kind)
    }

    pub fn plate(&self) -> u32 {
        self.store.plate()
    }

    pub fn total(&self) -> Plastic {
        let open = self.open.as_ref().map_or(0.0, |o| o.volume);
        Plastic { held: self.drop + self.pending + open - self.owed, ..self.total }
    }

    pub fn clear(&mut self, bed: &Bed) {
        self.close(bed);
        self.section = 0.0;
        self.store.clear();
        self.map.clear();
        self.contacts = Default::default();
        (self.travel, self.loose_end, self.slide) = (None, None, None);
        self.on_print = false;
        self.sagged.clear();
    }

    /// Bead number `i` as it was asked for: at the nozzle's height, before it sagged.
    pub fn as_asked(&self, i: usize, mut bead: Bead) -> Bead {
        if let Some(s) = self.sagged(i) {
            (bead.start[2], bead.end[2]) = (s.asked[0], s.asked[1]);
        }
        bead
    }

    fn sagged(&self, number: usize) -> Option<&Sagged> {
        if self.sagged.back().is_none_or(|s| s.number < number) {
            return None;
        }
        let at = self.sagged.partition_point(|s| s.number < number);
        self.sagged.get(at).filter(|s| s.number == number)
    }

    /// The bead being laid now, up to the latest sample.
    pub fn open_bead(&self) -> Option<Bead> {
        self.open.as_ref().and_then(|o| self.shape(o)).map(|(b, _)| b)
    }

    /// One tick: the nozzle is at `p`, and `flow` came out since the last one.
    #[inline]
    pub fn tick(&mut self, p: P3, flow: Flow, dt: f64, bed: &Bed) {
        // On a print that moves, everything happens where the nozzle is on the print.
        let p = match &mut self.slide {
            Some(s) => s.follow(p, self.unstuck && self.on_print && flow.mm3 > 0.0),
            None => p,
        };
        self.pending += flow.mm3;
        self.total.extruded += flow.mm3;
        self.temp_c = flow.temp_c;
        if flow.tool != self.tool {
            self.close(bed);
            self.tool = flow.tool;
        }
        let d = distance(p, self.last);
        if d < SAMPLE_MM {
            self.still_s = if flow.mm3 > 0.0 { 0.0 } else { self.still_s + dt };
            if self.still_s > FINISH_S {
                self.travel = None;
            }
            if self.pending > BIGGEST_BLOB_MM3 || (self.still_s > FINISH_S && self.is_busy()) {
                self.finish_at(bed);
            }
            return;
        }
        if let (None, Some(t), Some(soft)) = (&self.open, &mut self.travel, &self.soft) {
            // What seeps while the nozzle stands still stays on it.
            t.seeped += soft.seep(t.seeped, flow.gap_mm3, (self.still_s + dt).min(0.01));
            t.path += d;
        }
        self.still_s = 0.0;
        self.contacts.sweep(&self.map, &self.store, self.last, p, d, self.pending / d > STRING_MM2);
        self.sample(p, d, bed);
        self.last = p;
    }

    fn is_busy(&self) -> bool {
        self.open.is_some() || self.pending > 0.0
    }

    fn sample(&mut self, p: P3, d: f64, bed: &Bed) {
        let mut volume = std::mem::take(&mut self.pending);
        if self.owed > 0.0 {
            let paid = volume.min(self.owed);
            self.owed -= paid;
            volume -= paid;
        }
        if volume == 0.0 && self.open.is_none() {
            self.section = 0.0;
            return;
        }
        if volume > BLOB_MM3 {
            self.close(bed);
            self.blob(volume, bed);
            volume = 0.0;
        }
        let section = volume / d;
        if self.open.is_none() && self.section == 0.0 {
            self.section = section;
        } else {
            self.section += (section - self.section) * (d / FLOW_WINDOW_MM).min(1.0);
        }
        if self.section < MIN_SECTION_MM2 {
            self.close(bed);
            self.drop += volume;
            self.section = if volume == 0.0 { 0.0 } else { self.section };
            return;
        }

        let changed = self.open.as_mut().is_some_and(|o| {
            let average = (o.volume - o.drop) / o.path;
            let off = (self.section - average).abs() > self.cfg.flow_tolerance * average + 0.002;
            o.changed = if off { o.changed + d } else { 0.0 };
            o.changed > CHANGED_MM
        });
        if changed || !self.open.as_mut().is_none_or(|o| o.reach(p, &self.cfg)) {
            self.close(bed);
        }
        if self.open.is_none() {
            if self.travel.take().is_some_and(|t| self.thread(t, bed)) {
                // It took what would have started this line.
                self.pending += volume;
                self.section = 0.0;
                return;
            }
            if self.drop > BLOB_MM3 {
                self.blob(0.0, bed);
            }
            let mut o = Open::new(self.last);
            o.reach(p, &self.cfg);
            if self.drop <= BLOB_MM3 {
                o.drop = std::mem::take(&mut self.drop);
                o.volume = o.drop;
            }
            self.open = Some(o);
        }

        let mid = [0.5 * (p[0] + self.last[0]), 0.5 * (p[1] + self.last[1])];
        let z = 0.5 * (p[2] + self.last[2]);
        let gap = self.map.top(bed, mid[0], mid[1]).map_or(f64::INFINITY, |top| z - top);
        let strand = strand_mm(self.section);
        let same_layer = gap < 0.3 * self.layer;
        let touching = gap <= TOUCHING * strand;
        let o = self.open.as_ref().expect("opened above");
        let look = o.feel_in <= 0.0 || touching != o.touched;
        let felt = (!same_layer && look).then(|| {
            // Its direction and flow so far are steadier than those of this moment.
            let (from, section) = match distance(o.start, p) > FEEL_MM && o.path > 0.0 {
                true => (o.start, o.volume / o.path),
                false => (self.last, self.section),
            };
            self.feel([mid[0], mid[1], z], [p[0] - from[0], p[1] - from[1]], section, touching)
        });
        let o = self.open.as_mut().expect("opened above");
        if let Some(rest) = felt {
            (o.rest, o.touched) = (rest, touching);
            o.feel_in = match rest {
                Some(r) => FEEL_MM.max(FEEL_WELL_MM * (r.share - ENOUGH) / (1.0 - ENOUGH)),
                None if touching => FEEL_MM,
                None => FEEL_AIR_MM,
            };
            // Without a line below that runs its way, what's under the nozzle's middle decides.
            let share = rest.map_or(if touching { 1.0 } else { -REACH }, |r| r.share);
            o.free = (1.0 - share.max(0.0) / ENOUGH).max(0.0);
            o.round = ((ENOUGH - share) / (ENOUGH + CLINGS)).clamp(0.0, 1.0).powi(2);
        }
        o.feel_in -= d;
        let (free, round) = (o.free, o.round);
        let resting = touching || o.rest.is_some();
        if !same_layer {
            if resting {
                o.held_mm += d;
                o.gap_sum += if touching { gap } else { o.rest.map_or(gap, |r| r.gap) } * d;
            } else {
                o.loose_mm += d;
                o.loose_gap = o.loose_gap.min(gap);
            }
            // A support begins where its middle rests well, and ends where nothing does.
            if touching && free == 0.0 {
                o.supports += !o.on_support as u32;
                o.on_support = true;
            } else if free == 1.0 {
                o.on_support = false;
            }
            if free > 0.0 {
                o.hung_mm += d;
                o.free_sum += free * d;
                o.round_sum += round * d;
            }
        }
        if same_layer || free == 0.0 {
            o.air_from = None;
        } else if self.soft.is_some() {
            let from = *o.air_from.get_or_insert(o.path);
            if o.path + d - from > o.air[1] - o.air[0] {
                o.air = [from, o.path + d];
            }
            if resting {
                // It hangs from the line below, which doesn't sag any further.
                o.beside_mm += d;
                o.leans_mm += d;
            } else {
                o.not_looked += d;
            }
            if o.not_looked >= LOOK_ASIDE_MM {
                let (map, aside) = (&self.map, ASIDE * strand / d);
                let side = [(self.last[1] - p[1]) * aside, (p[0] - self.last[0]) * aside];
                let below = |s: f64| {
                    let top = map.top(bed, mid[0] + s * side[0], mid[1] + s * side[1]);
                    top.map_or(f64::INFINITY, |top| (z - top).max(0.0))
                };
                let least = below(1.0).min(below(-1.0));
                if least <= TOUCHING * strand {
                    o.beside_mm += o.not_looked;
                    o.beside_sum += least * o.not_looked;
                    o.beside_least = o.beside_least.min(least);
                }
                o.not_looked = 0.0;
            }
        }
        if self.unstuck {
            let printed = self.map.printed(mid[0], mid[1]) as f64;
            self.on_print = touching && !same_layer && z - printed <= TOUCHING * strand;
            if self.on_print && self.slide.is_none() {
                self.slide = Some(Slide::new(&self.store.reader().snapshot(), p, self.seed));
            }
        }
        o.volume += volume;
        o.path += d;
        o.end = p;
        o.temp_sum += self.temp_c * d;
    }

    /// How a line at `at` that runs `along` rests on the lines below that run its way. `None`
    /// without any, and where one that crosses it, a blob or the plate is right under it, `touching`.
    fn feel(&self, at: P3, along: [f64; 2], section: f64, touching: bool) -> Option<Rest> {
        let below = self.map.beads(at[0], at[1]);
        if touching && below[0] == NONE {
            return None;
        }
        let strand = strand_mm(section);
        let long = along[0].hypot(along[1]);
        if long == 0.0 {
            return None;
        }
        let along = along.map(|v| v / long);
        // The most that rests on a line to the left, and to the right.
        let mut sides = [Rest { share: f64::NEG_INFINITY, gap: 0.0 }; 2];
        // Whether this bead is below here and runs another way. `steps` along its line are left.
        fn add(l: &Layers, line: &Line, number: usize, steps: u8, sides: &mut [Rest; 2]) -> bool {
            let Line { at, along, section, strand } = *line;
            let Some(b) = l.store.get(number) else {
                return false;
            };
            let [start, end] = [b.start, b.end].map(|p| p.map(f64::from));
            // Far below, as most are. One that hangs is noted at the nozzle's height, further up.
            if start[2].max(end[2]) < at[2] - TOUCHING * strand - l.layer {
                return false;
            }
            let d = [end[0] - start[0], end[1] - start[1]];
            let length = d[0].hypot(d[1]);
            let way = if length > END_MM { d.map(|v| v / length) } else { along };
            let from = [at[0] - start[0], at[1] - start[1]];
            let f = from[0] * way[0] + from[1] * way[1];
            let f_in = (f / length.max(END_MM)).clamp(0.0, 1.0);
            let gap_to = |z: [f64; 2]| at[2] - (z[0] + (z[1] - z[0]) * f_in);
            let sagged = l.sagged(number);
            // A neighbor in this layer isn't below, however far it sags.
            let asked = sagged.map(|s| gap_to(s.asked.map(f64::from)));
            let gap = match asked {
                Some(gap) if gap < 0.3 * l.layer || sagged.is_some_and(|s| s.leans) => gap,
                _ => gap_to([start[2], end[2]]),
            };
            if gap < 0.3 * l.layer || gap > TOUCHING * strand {
                return false;
            }
            let same = way[0] * along[0] + way[1] * along[1];
            if same.abs() < SAME_WAY || start == end {
                return true;
            }
            // A line that hangs is narrower. It counts as if it were squeezed, or each layer would
            // find less to rest on than the one before.
            let flat = l.layer.min(strand);
            let half = |section: f64| 0.5 * width_mm(section, flat).min(MAX_WIDTH_MM);
            let [width, height] = [b.width_um, b.height_um].map(|v| 1e-3 * v as f64);
            let theirs = half(section_mm2(width, height)).max(0.5 * width);
            let ours = half(section);
            // Next to another bead of the same line? Their numbers follow each other.
            let next = match () {
                _ if f < -theirs => number.checked_sub(1),
                _ if f > length + theirs => Some(number + 1),
                _ => None,
            };
            if f < -theirs || f > length + theirs {
                let goes_on = |n: usize| {
                    let o = l.store.get(n)?;
                    let joint = if n < number { (o.end, b.start) } else { (o.start, b.end) };
                    (joint.0[..2] == joint.1[..2]).then_some(n)
                };
                if let (1.., Some(n)) = (steps, next.and_then(goes_on)) {
                    add(l, line, n, steps - 1, sides);
                }
                return false;
            }
            let aside = (way[0] * from[1] - way[1] * from[0]) * same.signum();
            let common = ours.min(aside.abs() + theirs) - (aside.abs() - theirs).max(-ours);
            let share = common / (2.0 * ours);
            let side = &mut sides[(aside > 0.0) as usize];
            if share > side.share.max(-REACH) {
                *side = Rest { share, gap };
            }
            false
        }
        let line = Line { at, along, section, strand };
        if add(self, &line, below[0] as usize, 3, &mut sides) && touching {
            return None;
        }
        add(self, &line, below[1] as usize, 3, &mut sides);
        let both = |sides: &[Rest; 2]| {
            let [a, b] = [sides[0].share, sides[1].share];
            a.max(b) + a.min(b).max(0.0)
        };
        if both(&sides) < ENOUGH {
            let width = width_mm(section, self.layer.min(strand)).min(MAX_WIDTH_MM);
            for way in [-0.25, 0.25] {
                let mut last = below;
                let found = sides.map(|s| s.share);
                for i in 1..=6 {
                    // Further out there's only less to rest on.
                    if sides.map(|s| s.share) != found {
                        break;
                    }
                    let off = way * i as f64 * width;
                    let here = self.map.beads(at[0] - along[1] * off, at[1] + along[0] * off);
                    for (number, before) in here.into_iter().zip(last) {
                        if number != before && number != NONE {
                            add(self, &line, number as usize, 3, &mut sides);
                        }
                    }
                    last = here;
                }
            }
        }
        let gap = sides[(sides[1].share > sides[0].share) as usize].gap;
        let share = both(&sides).min(1.0);
        (share > -REACH).then_some(Rest { share, gap })
    }

    /// Works out a bead's record, and its layer height if it rests on something.
    fn shape(&self, o: &Open) -> Option<(Bead, Option<f64>)> {
        let length = distance(o.start, o.end);
        if length < 1e-3 {
            return None;
        }
        let section = o.volume / length;
        let strand = strand_mm(section);
        // Only held at its ends, and mostly in the air between them.
        let bridge = o.loose_mm > 2.0 && o.supports <= 2 && o.loose_mm > o.held_mm;
        let gap = if o.held_mm > 0.0 && !bridge {
            Some((o.gap_sum / o.held_mm).max(0.03))
        } else {
            None
        };
        let string = section < STRING_MM2;
        let mut height = match gap {
            _ if string || bridge => strand,
            Some(_) => {
                // Rounder where too little of its width rests.
                let flat = o.flat_mm(strand);
                flat + (strand - flat) * (o.round_sum - o.loose_mm).max(0.0) / o.held_mm
            }
            None if o.loose_mm > 0.0 => o.loose_gap.min(strand),
            None => {
                let flat = self.layer.min(strand);
                let round = if self.latest.end == o.start { self.latest.round } else { 0.0 };
                flat + (strand - flat) * round
            }
        };
        let mut width = width_mm(section, height);
        // Its bottom stays where it is, so a line that climbs around the nozzle ends up higher.
        let bottom = height;
        if width > MAX_WIDTH_MM {
            width = MAX_WIDTH_MM.max(strand);
            height = height_mm(section, width);
        }
        let above = |p: P3| single([p[0], p[1], p[2] + height - bottom]);
        let bead = Bead {
            start: above(o.start),
            end: above(o.end),
            width_um: thousandths(width, 1e3),
            height_um: thousandths(height, 1e3),
            temp_c10: thousandths(o.temp_sum / o.path, 10.0),
            tool: self.tool,
            kind: match () {
                _ if string => kind::STRING,
                _ if bridge => kind::BRIDGE,
                _ => kind::UNKNOWN,
            },
        };
        Some((bead, gap.filter(|_| !string)))
    }

    fn close(&mut self, bed: &Bed) {
        let Some(mut o) = self.open.take() else {
            return;
        };
        self.on_print = false;
        let length = distance(o.start, o.end);
        let most = WART * self.body * length;
        if length < WART_MM && self.body > 0.0 && o.volume > most && !self.passed {
            self.drop += o.volume - most;
            o.volume = most;
            self.passed = true;
        } else {
            self.passed = false;
            if length >= WART_MM {
                self.body = o.volume / length;
            }
        }
        // Too little to lay stays on the nozzle, and the move without plastic has begun already.
        let shaped = self.shape(&o).filter(|(b, _)| {
            b.kind != kind::STRING || b.length_mm() >= MIN_STRING_MM
        });
        let Some((bead, gap)) = shaped else {
            self.drop += o.volume;
            self.begin_travel(o.start);
            return;
        };
        if let Some(g) = gap.filter(|g| {
            let level = (o.end[2] - o.start[2]).abs() < 0.1 * g;
            length >= LAYER_MM && level && o.loose_mm < o.held_mm
        }) {
            self.layer = g;
        }
        self.total.in_beads += o.volume;
        self.begin_travel(o.end);
        let round = match o.over_itself() {
            true if self.latest.end == o.start => self.latest.round,
            true => 0.0,
            false => o.round_sum / (o.held_mm + o.loose_mm),
        };
        self.latest = Latest { end: o.end, round };
        match self.sag(&o, bed) {
            Some(sag) if bead.kind != kind::STRING => self.lay_sagging(&o, bead, sag, bed),
            _ => self.lay(bead, None),
        }
    }

    fn lay(&mut self, bead: Bead, sagged: Option<Sagged>) {
        if bead.kind != kind::STRING {
            let [mut start, mut end] = [bead.start, bead.end].map(|p| p.map(f64::from));
            if let Some(s) = sagged.as_ref().filter(|s| s.leans) {
                [start[2], end[2]] = s.asked.map(f64::from);
            }
            let number = self.store.len() as u32;
            self.contacts.add(&bead, number);
            self.map.paint(start, end, bead.width_um as f64 * 1e-3, number, self.layer);
        }
        self.store.push(bead);
        if let Some(s) = sagged {
            if self.sagged.len() == SAGGED_KEPT {
                self.sagged.pop_front();
            }
            self.sagged.push_back(s);
        }
    }

    /// Works out how far a finished line hangs down, if it does.
    fn sag(&mut self, o: &Open, bed: &Bed) -> Option<Sag> {
        let before = self.loose_end.take().filter(|l| l.at == o.start);
        let soft = self.soft.as_ref()?;
        if let (true, Some(b)) = (o.over_itself(), &before) {
            let (run, drop) = (b.run + o.path, b.drop);
            self.loose_end = Some(Loose { at: o.end, run, drop });
            return (drop > 0.0).then_some(Sag {
                ends: [drop, drop],
                goes_on: true,
                middle: 0.0,
                air: [0.0, 1.0],
            });
        }
        // Held up at more than two places: the gaps are too short to matter.
        if o.air[1] == 0.0 || o.supports > 2 {
            return None;
        }
        let strand = strand_mm(o.volume / o.path);
        let [mut from, to] = o.air;
        let leans = o.leans_mm > 0.5 * o.hung_mm;
        if from < OWN_MM && before.as_ref().is_some_and(|b| leans || b.drop > 0.0) {
            from = 0.0;
        }
        let d = distance(o.start, o.end).max(1e-9);
        let dir = [0, 1].map(|i| (o.end[i] - o.start[i]) / d);
        // Held, if there's something just past the end. The map is too coarse to see it closer.
        let held = |p: P3, way: f64| {
            [0.2, 0.4].iter().any(|mm| {
                let p = [p[0] + dir[0] * way * mm, p[1] + dir[1] * way * mm, p[2]];
                let gap = self.map.top(bed, p[0], p[1]).map_or(f64::INFINITY, |top| p[2] - top);
                gap < 0.3 * self.layer
                    || gap <= TOUCHING * strand
                        && self
                            .feel(p, dir, o.volume / o.path, true)
                            .is_none_or(|r| r.share >= ENOUGH)
            })
        };
        let starts = from <= END_MM && (before.is_some() || !held(o.start, -1.0));
        let ends = to >= o.path - END_MM && !held(o.end, 1.0);
        let before = before.filter(|_| starts);
        let run = to - from + before.as_ref().map_or(0.0, |b| b.run);
        self.loose_end = ends.then_some(Loose { at: o.end, run, drop: 0.0 });
        if run < MIN_AIR_MM {
            return None;
        }

        let mut drop = soft.sag_mm(run, strand);
        if o.beside_mm > 0.5 * o.hung_mm {
            // It hangs from the line beside it, a little lower. If that's the edge of the layer
            // below, it isn't sagging itself.
            let mean = o.beside_sum / o.beside_mm;
            let neighbor = match o.beside_least > 0.7 * self.layer {
                true => 0.0,
                false if starts || ends => mean,
                // The average of a curve that hangs between its ends.
                false => 1.5 * mean,
            };
            drop = drop.min(neighbor + soft.sag_mm(BESIDE_MM, strand));
        }
        // Where part of it rests, it droops less.
        drop *= o.free_sum / o.hung_mm;
        let least = if o.hung_mm > o.loose_mm { MIN_DROOP_MM } else { MIN_SAG_MM };
        let goes_on = before.is_some();
        let first = if starts { before.map_or(drop, |b| b.drop) } else { 0.0 };
        let last = if ends { drop } else { 0.0 };
        let middle = if first > 0.0 || ends { 0.0 } else { drop };
        if let Some(l) = &mut self.loose_end {
            l.drop = last;
        }
        (first.max(last).max(middle) >= least).then_some(Sag {
            ends: [first, last],
            goes_on,
            middle,
            air: [from / o.path, to / o.path],
        })
    }

    /// Lays a line that hangs down somewhere: straight pieces along its curve, and what lies on
    /// something before and after that.
    fn lay_sagging(&mut self, o: &Open, whole: Bead, sag: Sag, bed: &Bed) {
        let length = distance(o.start, o.end);
        let strand = strand_mm(o.volume / length);
        let part_rests = o.hung_mm > o.loose_mm;
        // Down to what's below, but not onto its own neighbor, or a line that holds its edge.
        let hang = |f: f64, drop: f64| {
            let mut p = between(o.start, o.end, f);
            let top = self.map.top(bed, p[0], p[1]);
            let room = top.map_or(f64::INFINITY, |top| p[2] - top - strand);
            let beside = room < if part_rests { 0.0 } else { -0.5 * strand };
            p[2] -= if beside { drop } else { drop.min(room.max(0.0)) };
            p
        };
        const SHORT_MM: f64 = 0.5;
        let from = if sag.air[0] * length > SHORT_MM { sag.air[0] } else { 0.0 };
        let to = if (1.0 - sag.air[1]) * length > SHORT_MM { sag.air[1] } else { 1.0 };
        let n = match sag.middle {
            0.0 => 1,
            m => ((m / CURVE_MM).sqrt().ceil() as usize).clamp(2, 8),
        };
        let mut points = [(0.0, o.start); 11];
        let mut count = (from > 0.0) as usize;
        for i in 0..=n {
            let u = i as f64 / n as f64;
            let line = sag.ends[0] + (sag.ends[1] - sag.ends[0]) * u;
            let f = from + (to - from) * u;
            points[count] = (f, hang(f, line + sag.middle * 4.0 * u * (1.0 - u)));
            if sag.goes_on && i == 0 {
                points[count].1[2] = o.start[2] - sag.ends[0];
            }
            count += 1;
        }
        if let Some(l) = &mut self.loose_end {
            l.drop = o.end[2] - points[count - 1].1[2];
        }
        if to < 1.0 {
            points[count] = (1.0, o.end);
            count += 1;
        }
        let bridge = (to - from) * length > MIN_AIR_MM && o.beside_mm <= 0.5 * o.hung_mm;
        for pair in points[..count].windows(2) {
            let [(f0, start), (f1, end)] = [pair[0], pair[1]];
            let asked = [f0, f1].map(|f| between(o.start, o.end, f)[2] as f32);
            let section = o.volume * (f1 - f0) / distance(start, end).max(1e-6);
            let strand = strand_mm(section);
            let in_air = f0 >= from && f1 <= to;
            let height = match o.held_mm {
                _ if o.over_itself() => 1e-3 * whole.height_um as f64,
                0.0 => strand,
                _ if in_air && bridge => strand,
                _ if in_air => {
                    // Its edge sinks, but it's no thicker than its layer.
                    let flat = o.flat_mm(strand);
                    flat + (strand - flat) * o.round_sum / o.hung_mm
                }
                _ => o.flat_mm(strand),
            };
            let bead = Bead {
                start: single(start),
                end: single(end),
                width_um: thousandths(width_mm(section, height).min(MAX_WIDTH_MM), 1e3),
                height_um: thousandths(height, 1e3),
                kind: match in_air {
                    true if bridge => kind::BRIDGE,
                    true => whole.kind,
                    false => kind::UNKNOWN,
                },
                ..whole
            };
            let leans = in_air && o.leans_mm > 0.5 * o.hung_mm;
            self.lay(bead, Some(Sagged { number: self.store.len(), asked, leans }));
        }
    }

    fn begin_travel(&mut self, from: P3) {
        if self.soft.is_some() {
            self.travel = Some(Travel { from, path: 0.0, seeped: 0.0 });
        }
    }

    /// Lays the thread that a move without plastic has drawn, straight from the last bead to here.
    /// Returns whether there is one.
    fn thread(&mut self, t: Travel, bed: &Bed) -> bool {
        let to = self.last;
        let length = distance(t.from, to);
        if t.path < MIN_THREAD_MM || length < MIN_THREAD_MM || t.seeped < MIN_THREAD_MM3 {
            return false;
        }
        let volume = t.seeped.min(STRING_MM2 * length);
        let width = strand_mm(volume / length);
        if width < MIN_THREAD_WIDTH_MM || (to[2] - t.from[2]).abs() > THREAD_CLIMB_MM {
            return false;
        }
        let shares: &[f64] = if length > LONG_THREAD_MM { &THREAD_SHARES } else { &[1.0] };
        let n = shares.len();
        let slack = (THREAD_SLACK * length).min(MOST_SLACK_MM);
        let mut start = t.from;
        for (i, share) in shares.iter().enumerate() {
            let mut end = between(t.from, to, (i + 1) as f64 / n as f64);
            if i + 1 < n {
                // It hangs a little, or lies on what's below.
                let below = self.map.top(bed, end[0], end[1]).unwrap_or(f64::NEG_INFINITY);
                end[2] = (end[2] - slack).max((below + width).min(end[2]));
            }
            let mm = strand_mm(volume * share / distance(start, end));
            self.lay(Bead {
                start: single(start),
                end: single(end),
                width_um: thousandths(mm, 1e3),
                height_um: thousandths(mm, 1e3),
                temp_c10: thousandths(self.temp_c, 10.0),
                tool: self.tool,
                kind: kind::STRING,
            }, None);
            start = end;
        }
        self.total.in_beads += volume;
        self.owed += volume;
        true
    }

    /// Plastic pushed out with the nozzle standing still, with what already hung from it.
    fn blob(&mut self, volume: f64, bed: &Bed) {
        let volume = volume + std::mem::take(&mut self.drop);
        let [x, y, z] = self.last;
        let gap = self.map.top(bed, x, y).map_or(f64::INFINITY, |top| z - top);
        let ball = (volume / FRAC_PI_4).cbrt();
        if gap > ball && volume < HANGING_MM3 {
            self.drop = volume;
            return;
        }
        let number = self.store.len() as u32;
        // What falls lies loose, and so does what lands on a heap of it.
        let loose = gap > ball || self.contacts.is_loose(self.map.beads(x, y)[0]);
        let mut height = ball.min(gap.max(0.05));
        let mut width = (volume / (FRAC_PI_4 * height)).sqrt();
        if width > MAX_WIDTH_MM.max(ball) {
            // Too much to spread: it climbs around the nozzle.
            width = MAX_WIDTH_MM.max(ball);
            height = 4.0 * volume / (PI * width * width);
        }
        // It fills the gap under the nozzle, or drops, or climbs: always resting on what's below.
        let top = [x, y, if gap.is_finite() { z - gap + height } else { z }];
        self.begin_travel(top);
        self.map.paint(top, top, width, number, self.layer);
        self.total.in_beads += volume;
        let bead = Bead {
            start: single(top),
            end: single(top),
            width_um: thousandths(width, 1e3),
            height_um: thousandths(height, 1e3),
            temp_c10: thousandths(self.temp_c, 10.0),
            tool: self.tool,
            kind: kind::PURGE,
        };
        match loose {
            true => self.contacts.add_loose(number),
            false => self.contacts.add(&bead, number),
        }
        self.store.push(bead);
    }

    /// Ends the open bead: the nozzle has stopped.
    fn finish_at(&mut self, bed: &Bed) {
        self.close(bed);
        let volume = std::mem::take(&mut self.pending);
        if volume > BLOB_MM3 {
            self.blob(volume, bed);
        } else {
            self.drop += volume;
        }
        self.section = 0.0;
        self.travel = None;
    }

    /// The nozzle is somewhere else now, without having gone there. Call `rest` first.
    pub fn jump(&mut self, p: P3) {
        (self.last, self.loose_end) = (p, None);
    }

    /// Call when nothing will move or flow for a while.
    pub fn rest(&mut self, bed: &Bed) {
        if self.is_busy() {
            self.finish_at(bed);
        }
        self.travel = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{BedConfig, SoftConfig};
    use std::time::{Duration, Instant};

    const TICK_S: f64 = 1e-4;
    const HOT: Flow = Flow { mm3: 0.0, gap_mm3: 0.0, temp_c: 255.0, tool: 0 };

    fn layers(perfect: bool) -> (Layers, Bed) {
        let bed = BedConfig::default();
        let map = HeightMap::new(&bed, 0.25);
        let soft = (!perfect).then(|| Soft::new(SoftConfig::default(), 40.0));
        let mut l = Layers::new(BeadConfig::default(), map, [5.0, 5.0, 0.2], soft, 0);
        l.set_air(1.0, 255.0, 0.5, 50.0);
        (l, Bed::new(bed))
    }

    /// Moves at 200 mm/s, with `mm2` of plastic in each mm of the way.
    fn go(l: &mut Layers, bed: &Bed, from: P3, to: P3, mm2: f64) {
        let length = distance(from, to);
        let n = (length / (200.0 * TICK_S)).ceil() as usize;
        for i in 1..=n {
            let flow = Flow { mm3: mm2 * length / n as f64, ..HOT };
            l.tick(between(from, to, i as f64 / n as f64), flow, TICK_S, bed);
        }
    }

    /// Stands still while this much plastic comes out.
    fn push_out(l: &mut Layers, bed: &Bed, at: P3, mm3: f64) {
        for _ in 0..1000 {
            l.tick(at, Flow { mm3: mm3 / 1000.0, ..HOT }, TICK_S, bed);
        }
        l.rest(bed);
    }

    fn struck(l: &mut Layers) -> Option<&'static str> {
        l.contacts.event.take().map(|e| match e {
            crate::EventKind::Contact { part, .. } => part,
            _ => unreachable!(),
        })
    }

    #[test]
    fn plastic_that_fell_is_not_struck() {
        // Loading at the park spot, as `printers/ten-color` does before a print.
        let (mut l, bed) = layers(true);
        let park = [165.0, 5.0, 20.0];
        l.jump(park);
        push_out(&mut l, &bed, park, 300.0);
        assert!(l.count() > 1, "it falls in several lumps");
        let low = [165.0, 5.0, 0.4];
        go(&mut l, &bed, park, low, 0.0);
        assert_eq!(struck(&mut l), None);
        go(&mut l, &bed, low, [200.0, 5.0, 0.4], 0.2);
        assert_eq!(struck(&mut l), None);

        // A lump squeezed out right under the nozzle stays where it is, and is in the way.
        let (mut l, bed) = layers(true);
        let near = [165.0, 5.0, 1.0];
        l.jump(near);
        push_out(&mut l, &bed, near, 20.0);
        go(&mut l, &bed, near, [165.0, 5.0, 0.4], 0.0);
        assert_eq!(struck(&mut l), Some("nozzle struck the print"));
    }

    /// Six layers of 5 mm lines, on 200 mm of the plate. With `gaps`, every second layer has a gap
    /// for every line, so 22% of all lines hang in the air.
    fn print(perfect: bool, gaps: bool) -> (Duration, usize) {
        let (mut l, bed) = layers(perfect);
        let clock = Instant::now();
        let mut at = [5.0, 5.0, 0.2];
        for layer in 0..6 {
            let z = 0.2 + 0.2 * layer as f64;
            for row in 0..200 {
                let y = 5.0 + 0.42 * row as f64;
                for i in 0..40 {
                    // Lines of 5 mm at a slight angle to each other, so each is a bead.
                    let to = [5.0 + 5.0 * (i + 1) as f64, y + 0.1 * (i % 2) as f64, z];
                    let sparse = gaps && layer % 2 == 1 && i % 2 == 1;
                    go(&mut l, &bed, at, to, if sparse { 0.0 } else { 0.08 });
                    at = to;
                }
                let next = [5.0, y + 0.42, z];
                go(&mut l, &bed, at, next, 0.0);
                at = next;
            }
        }
        l.rest(&bed);
        (clock.elapsed(), l.count())
    }

    /// `cargo test --release -p sim-machine --lib -- --ignored --nocapture cost`
    #[test]
    #[ignore = "a measurement: run it alone, with --release"]
    fn cost_of_a_bead() {
        for (name, gaps) in [("on the layer below", false), ("across gaps", true)] {
            let best = |perfect: bool| {
                (0..7).map(|_| print(perfect, gaps)).min().expect("seven runs")
            };
            let ((plain, few), (real, many)) = (best(true), best(false));
            let ns = |d: Duration, n: usize| d.as_secs_f64() * 1e9 / n as f64;
            println!(
                "{name}: {:.0} ns a bead without the effects ({few} beads), {:.0} with ({many})",
                ns(plain, few),
                ns(real, many),
            );
        }
    }
}
