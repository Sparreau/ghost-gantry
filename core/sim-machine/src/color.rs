//! What color comes out of the nozzle after a filament change.
//!
//! Molten plastic creeps along the hotend's wall and runs down its middle, so the old color goes on
//! coming out, thinner and thinner, long after the new one has arrived. The flow is cut into rings.
//! Each ring is a pipe of its own, and what leaves the nozzle is their sum.

use serde::Deserialize;
use std::collections::{BTreeMap, VecDeque};

/// Rings of equal area.
const RINGS: usize = 64;
/// Plastic between two looks at the color.
const STEP_MM3: f64 = 0.5;
/// Beads carry one byte: the tools themselves, and above them mixed colors as they come up.
pub const TOOLS: u8 = 16;
/// Two mixes closer than this get one number. A trained eye tells 1 apart, side by side.
const SAME: f64 = 1.2;
/// Off by less than this and a bead counts as clean.
pub const CLEAN: f64 = 2.0;

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct WashoutConfig {
    /// Molten plastic between the heat break and the nozzle's tip.
    pub melt_mm3: f64,
    /// How much thinner plastic gets when it's sheared: 1 for water, about 0.4 for ABS.
    pub flow_index: f64,
    /// Speed at the wall as a share of the average. It sets how long the last trace takes.
    pub wall_slip: f64,
}
impl Default for WashoutConfig {
    fn default() -> Self {
        Self { melt_mm3: 80.0, flow_index: 0.4, wall_slip: 0.15 }
    }
}

/// Shares of tools in what comes out, largest first. They add up to 1.
pub type Mix = Vec<(u8, f64)>;

pub struct Washout {
    melt_mm3: f64,
    /// Share of the flow in each ring, and how long plastic takes through it: 1 is the average.
    rings: Vec<(f64, f64)>,
    longest: f64,
    out: f64,
    looked: f64,
    /// What has gone through: from this much plastic on, this tool.
    past: VecDeque<(f64, u8)>,
}

impl Washout {
    pub fn new(cfg: &WashoutConfig, tool: u8) -> Self {
        let power = (cfg.flow_index + 1.0) / cfg.flow_index;
        let middle = (3.0 * cfg.flow_index + 1.0) / (cfg.flow_index + 1.0);
        let mut rings: Vec<(f64, f64)> = (0..RINGS)
            .map(|i| {
                let radius = ((i as f64 + 0.5) / RINGS as f64).sqrt();
                let speed = cfg.wall_slip
                    + (1.0 - cfg.wall_slip) * middle * (1.0 - radius.powf(power));
                (speed, 1.0 / speed)
            })
            .collect();
        let all: f64 = rings.iter().map(|r| r.0).sum();
        rings.iter_mut().for_each(|r| r.0 /= all);
        let longest = rings.iter().map(|r| r.1).fold(0.0, f64::max);
        Self {
            melt_mm3: cfg.melt_mm3,
            rings,
            longest,
            out: 0.0,
            looked: f64::NEG_INFINITY,
            past: VecDeque::from([(f64::NEG_INFINITY, tool)]),
        }
    }

    /// `volume` came out, and the plastic now at the tip belongs to `tool`. `ahead` tells whose
    /// plastic lies this many mm^3 up the hotend. Returns the mix, when it's time for a new look.
    pub fn flow(&mut self, volume: f64, tool: u8, ahead: impl Fn(f64) -> u8) -> Option<Mix> {
        if volume <= 0.0 {
            return None;
        }
        if self.past.back().is_none_or(|p| p.1 != tool) {
            self.past.push_back((self.out, tool));
        }
        self.out += volume;
        if self.out < self.looked + STEP_MM3 {
            return None;
        }
        self.looked = self.out;
        while self.past.len() > 1 && self.past[1].0 < self.out - self.melt_mm3 * self.longest {
            self.past.pop_front();
        }
        let mut mix: Mix = Vec::new();
        for &(share, lag) in &self.rings {
            // A slow ring is still giving what entered long ago. A quick one is ahead.
            let up = self.melt_mm3 * (1.0 - lag);
            let tool = if up > 0.0 { ahead(up) } else { self.passed(self.out + up) };
            match mix.iter_mut().find(|m| m.0 == tool) {
                Some(m) => m.1 += share,
                None => mix.push((tool, share)),
            }
        }
        mix.sort_by(|a, b| b.1.total_cmp(&a.1));
        Some(mix)
    }

    fn passed(&self, at: f64) -> u8 {
        self.past.iter().rev().find(|p| p.0 <= at).unwrap_or(&self.past[0]).1
    }
}

// ---- Color ----

/// How plastic takes up and scatters light, by Kubelka and Munk's rule for mixing paints.
#[derive(Clone, Copy)]
struct Pigment {
    /// Taken up, for each of red, green and blue.
    k: [f64; 3],
    /// Scattered. White does it most, so a little white shows in black, though not the reverse.
    s: f64,
    /// What the rule's own limits below took from the color. Given back in proportion, so that a
    /// mix runs into the clean color without a step.
    lost: [f64; 3],
}
/// The rule can't handle a perfect black or white. Nor does an eye see one: any plastic's surface
/// reflects about this much light, so colors are compared with it.
const REFLECTS: [f64; 2] = [0.03, 0.93];
/// Black's scattering, white's being 1.
const DARK_SCATTERS: f64 = 0.25;

fn linear(byte: u8) -> f64 {
    let v = byte as f64 / 255.0;
    if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
}

fn byte(linear: f64) -> u8 {
    let v = if linear <= 0.003_130_8 { linear * 12.92 } else { 1.055 * linear.powf(1.0 / 2.4) - 0.055 };
    (v * 255.0).round().clamp(0.0, 255.0) as u8
}

pub fn parse_hex(hex: &str) -> Option<[u8; 3]> {
    let hex = hex.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let part = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([part(0)?, part(2)?, part(4)?])
}

fn luminance([r, g, b]: [f64; 3]) -> f64 {
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

fn pigment(color: [u8; 3]) -> Pigment {
    let given = color.map(linear);
    let r = given.map(|c| c.clamp(REFLECTS[0], REFLECTS[1]));
    let s = DARK_SCATTERS + (1.0 - DARK_SCATTERS) * luminance(r);
    let lost = std::array::from_fn(|i| given[i] - r[i]);
    Pigment { k: r.map(|r| s * (1.0 - r).powi(2) / (2.0 * r)), s, lost }
}

fn reflected(p: Pigment) -> [f64; 3] {
    p.k.map(|k| k / p.s).map(|ks| 1.0 + ks - (ks * ks + 2.0 * ks).sqrt())
}

/// The color to draw: exactly the filament's own when nothing else is mixed in.
fn drawn(p: Pigment) -> [f64; 3] {
    let r = reflected(p);
    std::array::from_fn(|i| r[i] + p.lost[i])
}

/// CIE L*a*b* under daylight, where a distance of about 1 is the smallest anyone sees.
fn lab([r, g, b]: [f64; 3]) -> [f64; 3] {
    let f = |v: f64| if v > 0.008_856 { v.cbrt() } else { 7.787 * v + 16.0 / 116.0 };
    let x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505);
    let y = f(luminance([r, g, b]));
    let z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
    [116.0 * y - 16.0, 500.0 * (x - y), 200.0 * (y - z)]
}

fn apart(a: [f64; 3], b: [f64; 3]) -> f64 {
    a.iter().zip(b).map(|(a, b)| (a - b).powi(2)).sum::<f64>().sqrt()
}

struct Shade {
    lab: [f64; 3],
    hex: String,
}

/// The colors beads can have: each tool's own, and the mixes seen so far on this plate.
#[derive(Default)]
pub struct Palette {
    tools: BTreeMap<u8, Pigment>,
    mixes: Vec<Shade>,
}

impl Palette {
    pub fn set_tool(&mut self, tool: u8, color: [u8; 3]) {
        self.tools.insert(tool, pigment(color));
    }

    pub fn clear(&mut self) {
        self.mixes.clear();
    }

    /// A bead's number for this mix when `tool` is what's meant to come out, and how far off its
    /// color is.
    pub fn number(&mut self, tool: u8, mix: &Mix) -> (u8, f64) {
        let Some(&pure) = self.tools.get(&tool) else {
            return (tool, 0.0);
        };
        let mut sum = Pigment { k: [0.0; 3], s: 0.0, lost: [0.0; 3] };
        for (t, share) in mix {
            let p = self.tools.get(t).copied().unwrap_or(pure);
            for i in 0..3 {
                sum.k[i] += share * p.k[i];
                sum.lost[i] += share * p.lost[i];
            }
            sum.s += share * p.s;
        }
        let (now, meant) = (lab(reflected(sum)), lab(reflected(pure)));
        let off = apart(now, meant);
        if off < SAME {
            return (tool, off);
        }
        // Coming close to another tool's color is still a mix: the page may show it differently.
        let nearest = self
            .mixes
            .iter()
            .enumerate()
            .map(|(i, s)| (i, apart(s.lab, now)))
            .min_by(|a, b| a.1.total_cmp(&b.1));
        // Ten colors make far more mixes than there are numbers. As they run out, share sooner.
        let left = (u8::MAX - TOOLS) as usize - self.mixes.len();
        let same = if left == 0 { f64::INFINITY } else { SAME + 0.1 * (140.0 - left as f64).max(0.0) };
        let i = match nearest {
            Some((i, d)) if d < same => i,
            _ => {
                let [r, g, b] = drawn(sum).map(byte);
                self.mixes.push(Shade { lab: now, hex: format!("#{r:02x}{g:02x}{b:02x}") });
                self.mixes.len() - 1
            }
        };
        (TOOLS + i as u8, off)
    }

    /// Mixed colors, the first being number `TOOLS`.
    pub fn mixes(&self) -> impl Iterator<Item = (u8, &str)> {
        self.mixes.iter().enumerate().map(|(i, s)| (TOOLS + i as u8, s.hex.as_str()))
    }

    pub fn len(&self) -> usize {
        self.mixes.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLACK: [u8; 3] = [0x16, 0x16, 0x18];
    const WHITE: [u8; 3] = [0xf4, 0xf4, 0xf0];

    /// Plastic to flush from tool 0 to tool 1, with nothing of the old left but the smear on the
    /// wall, until it's `off` or closer.
    fn flush(from: [u8; 3], to: [u8; 3], off: f64) -> f64 {
        let mut w = Washout::new(&WashoutConfig::default(), 0);
        let mut p = Palette::default();
        p.set_tool(0, from);
        p.set_tool(1, to);
        for _ in 0..10_000 {
            w.flow(0.1, 0, |_| 0);
        }
        let mut dirty = 0.0;
        for i in 1..30_000 {
            if let Some(mix) = w.flow(0.1, 1, |_| 1) {
                let sum: f64 = mix.iter().map(|m| m.1).sum();
                assert!((sum - 1.0).abs() < 1e-9);
                if p.number(1, &mix).1 > off {
                    dirty = i as f64 * 0.1;
                }
            }
        }
        dirty
    }

    /// OrcaSlicer's own estimates (2.5.4, `FlushVolCalc.cpp`), without the printer's minimum. They're
    /// a formula, not measurements, so being within a factor of 2 and in the same order is all
    /// this model claims.
    #[test]
    fn flushing_takes_about_what_orcaslicer_says() {
        const FRAGMENT: f64 = 20.0;
        let (red, orange, gray) = ([0xc4, 0x16, 0x1c], [0xf2, 0x6a, 0x1b], [0x8a, 0x8d, 0x91]);
        let mut before = f64::INFINITY;
        for (from, to, orca) in [
            (BLACK, WHITE, 510.0),
            (BLACK, gray, 330.0),
            (red, orange, 262.0),
            (WHITE, BLACK, 72.0),
        ] {
            let ours = FRAGMENT + flush(from, to, CLEAN);
            println!("{from:x?} to {to:x?}: {ours:.0} mm3, OrcaSlicer {orca:.0}");
            assert!((0.5..2.0).contains(&(ours / orca)), "{ours} against {orca}");
            assert!(ours < before);
            before = ours;
        }
        assert!(flush(BLACK, WHITE, 10.0) < 0.75 * flush(BLACK, WHITE, CLEAN));
    }

    #[test]
    fn a_color_that_never_changes_is_never_mixed() {
        let mut w = Washout::new(&WashoutConfig::default(), 3);
        for _ in 0..1000 {
            if let Some(mix) = w.flow(1.0, 3, |_| 3) {
                assert_eq!(mix.len(), 1);
                assert_eq!(mix[0].0, 3);
            }
        }
    }

    #[test]
    fn the_new_color_shows_early_in_the_middle_of_the_flow() {
        let mut w = Washout::new(&WashoutConfig::default(), 0);
        w.flow(1.0, 0, |_| 0);
        // The new color starts 20 mm3 up the hotend.
        let mix = w.flow(1.0, 0, |up| (up > 20.0) as u8).unwrap();
        assert!(mix[0].0 == 0 && mix[1].0 == 1 && mix[1].1 > 0.1, "{mix:?}");
    }

    #[test]
    fn a_clean_color_is_exactly_the_filaments_and_a_mix_runs_into_it() {
        for (from, to) in [(WHITE, [0xc4, 0x16, 0x1c]), (WHITE, BLACK), (BLACK, WHITE)] {
            let mut p = Palette::default();
            p.set_tool(0, from);
            p.set_tool(1, to);
            assert_eq!(drawn(pigment(to)).map(byte), to);
            let last = (0..4000)
                .map(|i| p.number(1, &vec![(0, 0.2 - i as f64 * 5e-5), (1, 0.8 + i as f64 * 5e-5)]).0)
                .take_while(|&n| n >= TOOLS)
                .last();
            let hex = &p.mixes[(last.unwrap() - TOOLS) as usize].hex;
            let step = apart(lab(parse_hex(hex).unwrap().map(linear)), lab(to.map(linear)));
            // The most is next to black, where the surface's own reflection hides it.
            assert!(step < 5.0, "{hex} is {step:.1} from {to:x?}");
        }
    }

    /// How far off the worst bead is drawn, over these changes between ten sample colors.
    fn worst(changes: impl Iterator<Item = (u8, u8)>) -> f64 {
        let tools = [
            0x161618, 0xf4f4f0, 0xc4161c, 0xf5c400, 0x1f4fa8, 0x1e8a3c, 0xf26a1b, 0x8a8d91, 0x6a3ba0, 0x0f9aa0,
        ];
        let mut p = Palette::default();
        for (n, rgb) in tools.iter().enumerate() {
            p.set_tool(n as u8, [(rgb >> 16) as u8, (rgb >> 8) as u8, *rgb as u8]);
        }
        let mut worst: f64 = 0.0;
        for (a, b) in changes {
            for old in (0..=40).rev().map(|i| i as f64 / 40.0) {
                let (n, _) = p.number(b, &vec![(a, old), (b, 1.0 - old)]);
                if n >= TOOLS {
                    // A palette with nothing else in it draws this mix exactly.
                    let mut exact = Palette { tools: p.tools.clone(), mixes: vec![] };
                    exact.number(b, &vec![(a, old), (b, 1.0 - old)]);
                    worst = worst.max(apart(p.mixes[(n - TOOLS) as usize].lab, exact.mixes[0].lab));
                }
            }
        }
        println!("{} mixes, the worst {worst:.1} off", p.len());
        worst
    }

    #[test]
    fn mixes_stay_true_though_numbers_run_out() {
        // Up through ten colors on one layer and down on the next, as slicers do, for ten layers.
        let up_down = (0..10).flat_map(|_| (0..9).map(|a| (a, a + 1)).chain((1..10).rev().map(|a| (a, a - 1))));
        assert!(worst(up_down) < 8.0);
        // Every color after every other one.
        assert!(worst((1..10).flat_map(|by| (0..10).map(move |a| (a, (a + by) % 10)))) < 16.0);
    }

    #[test]
    fn mixes_share_numbers_and_never_run_out_of_them() {
        let mut p = Palette::default();
        p.set_tool(0, BLACK);
        p.set_tool(1, WHITE);
        let half = vec![(0, 0.5), (1, 0.5)];
        let (first, off) = p.number(1, &half);
        assert!(first >= TOOLS && off > 20.0);
        assert_eq!(p.number(1, &half).0, first);
        assert_eq!(p.number(1, &vec![(1, 1.0)]), (1, 0.0));
        for i in 0..3000u32 {
            let hue = |k: u32| (i.wrapping_mul(k) >> 3) as u8;
            p.set_tool(2, [hue(2_654_435_761), hue(40_503), hue(9973)]);
            p.number(1, &vec![(2, 0.6), (1, 0.4)]);
        }
        assert!(p.len() <= 239);
        assert!(p.mixes().all(|(n, hex)| n >= TOOLS && parse_hex(hex).is_some()));
    }
}
