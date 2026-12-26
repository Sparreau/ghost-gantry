//! Small prints, with the nozzle held at one heat.

use super::*;
use sim_machine::Bead;

pub const SHAPER: Option<[f64; 2]> = Some([49.4, 35.6]);
pub const ADVANCE: f64 = 0.035;

/// The nozzle held at a fixed heat by a huge heat store, so only the plastic is under test.
pub fn hot(c: &mut MachineConfig, celsius: f64) {
    c.heat.hotend_start_c = Some(celsius);
    c.heat.nozzle_j_k = 1e9;
    c.heat.core_j_k = 1e9;
    // Kept cool enough not to jam.
    c.heat.room_c = 25.0;
    c.heat.toolhead_j_k = 1.0;
    c.heat.toolhead_loss_w_k = 0.0;
    c.heat.toolhead_fan_loss_w_k = 1.0;
    c.heat.toolhead_w = 0.0;
    c.heat.nozzle_to_toolhead = 0.0;
}

pub fn ready(at: [f64; 3]) -> Rig {
    ready_with(at, 255.0, |_| ())
}

/// At another heat, or with other settings.
pub fn ready_with(at: [f64; 3], celsius: f64, f: impl FnOnce(&mut MachineConfig)) -> Rig {
    let mut r = Rig::homed(at, |c| {
        hot(c, celsius);
        f(c);
    });
    let fan = r.m.fan_id("hotend_fan").unwrap();
    r.m.fan(0, fan, 1.0);
    r.wait(1.0);
    r
}

pub fn run(r: &mut Rig, plan: Plan, advance: f64, shaper: Option<[f64; 2]>) {
    let path = plan.path(advance, shaper);
    r.follow(path.seconds(), |t| path.motors(t), |_| false);
    r.wait(1.0);
}

pub fn beads(r: &Rig) -> Vec<Bead> {
    r.m.beads().snapshot().iter().collect()
}

pub fn plan(r: &Rig) -> Plan {
    Plan::new(r.position(), r.motor_mm(E))
}

/// A slicer's idea of a small part: rounded outline in two walls, a round hole, and infill.
/// Returns how many lines of G-code extrude.
pub fn part(p: &mut Plan, layers: usize, size: f64) -> usize {
    let mut lines = 0;
    let (cx, cy) = (100.0, 100.0);
    const W: f64 = 0.42;
    const H: f64 = 0.2;
    let ring = |points: &[[f64; 2]], speed: f64, p: &mut Plan| -> usize {
        travel(p, points[0]);
        for q in points[1..].iter().chain(&points[..1]) {
            p.print(q[0], q[1], W, H, speed);
        }
        points.len()
    };
    for layer in 0..layers {
        let at = p.position();
        p.line([at[0], at[1], 0.2 + layer as f64 * H], 0.0, 15.0);
        for (inset, speed) in [(W, 100.0), (0.0, 60.0)] {
            let half = size / 2.0 - inset - W / 2.0;
            let r = 4.0 - inset;
            let mut outline = Vec::new();
            for (corner, (sx, sy)) in
                [(1.0, 1.0), (-1.0, 1.0), (-1.0, -1.0), (1.0, -1.0)].into_iter().enumerate()
            {
                for k in 0..=8 {
                    let a = (corner as f64 + k as f64 / 8.0) * std::f64::consts::FRAC_PI_2;
                    let c = [cx + sx * (half - r), cy + sy * (half - r)];
                    outline.push([c[0] + r * a.cos(), c[1] + r * a.sin()]);
                }
            }
            lines += ring(&outline, speed, p);
            let hole = 3.0 + inset + W / 2.0;
            let circle: Vec<[f64; 2]> = (0..48)
                .map(|k| k as f64 / 48.0 * std::f64::consts::TAU)
                .map(|a| [cx + hole * a.cos(), cy + hole * a.sin()])
                .collect();
            lines += ring(&circle, speed, p);
        }
        // Solid first and last layers, sparse between.
        let solid = layer == 0 || layer + 1 == layers;
        let gap = if solid { 0.42 } else { 2.4 };
        let half = size / 2.0 - 2.5 * W;
        let mut u = -half + 0.2;
        let mut back = false;
        while u < half {
            let y = |v: f64| if layer % 2 == 0 { [cx + v, cy + u] } else { [cx + u, cy + v] };
            let hole = (3.0f64 + 2.5 * W).powi(2) - u * u;
            let cut = if hole > 0.0 { hole.sqrt() } else { 0.0 };
            let mut spans = if cut > 0.0 { vec![(-half, -cut), (cut, half)] } else { vec![(-half, half)] };
            if back {
                spans = spans.into_iter().rev().map(|(a, b)| (b, a)).collect();
            }
            for (a, b) in spans {
                travel(p, y(a));
                let to = y(b);
                p.print(to[0], to[1], W, H, 80.0);
                lines += 1;
            }
            back = !back;
            u += gap;
        }
    }
    lines
}

/// A move without plastic: short hops as they are, longer ones with a retraction.
pub fn travel(p: &mut Plan, to: [f64; 2]) {
    let at = p.position();
    let far = (to[0] - at[0]).hypot(to[1] - at[1]);
    if far > 2.0 {
        p.extrude(-0.4, 30.0);
    }
    p.line([to[0], to[1], at[2]], 0.0, 300.0);
    if far > 2.0 {
        p.extrude(0.4, 30.0);
    }
}
