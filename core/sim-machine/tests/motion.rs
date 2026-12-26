//! Known answers for where things are.

mod common;

use common::*;
use sim_machine::config::BedConfig;
use sim_machine::EventKind;
use sim_types::{Ns, World};

fn close(a: f64, b: f64, tol: f64) {
    assert!((a - b).abs() <= tol, "{a} should be within {tol} of {b}");
}

fn exact(r: &mut Rig) -> [f64; 3] {
    r.m.exact_xyz(r.t)
}

#[test]
fn corexy_motors_move_the_head_the_right_way() {
    // stepper_x alone moves the head along X and Y together; stepper_y moves X up and Y down.
    for (motor, sign) in [(0, 1.0), (1, -1.0)] {
        let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
        for _ in 0..3200 {
            r.t += 20_000;
            r.step(motor, true);
        }
        // 3200 steps are 20 mm of belt, so 10 mm along each axis.
        let [x, y, _] = exact(&mut r);
        close(x, 110.0, 1e-9);
        close(y, 100.0 + sign * 10.0, 1e-9);
    }
    // DIR low is positive on stepper_x, as its `dir_pin: !PF12` would say.
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    r.m.step(r.t, 0, false, 32);
    assert!(exact(&mut r)[0] > 100.0);
}

#[test]
fn a_move_ends_exactly_where_the_steps_say() {
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    r.go([250.0, 60.0, 35.0], 300.0, 3000.0);
    let believed = r.position();
    let [x, y, z] = exact(&mut r);
    close(x, believed[0], 1e-9);
    close(y, believed[1], 1e-9);
    close(z, believed[2], 1e-9);
    close(x, 250.0, 0.0063);
    // The spring follows and settles on the same place.
    r.wait(0.5);
    let s = r.m.snapshot(r.t);
    close(s.pose.xyz[0], x, 1e-4);
    close(s.pose.xyz[1], y, 1e-4);
    // Rotor angles: 40 mm of belt, or 8 mm of Z, for each turn.
    let turns = |i: usize| s.pose.motors[i] / std::f64::consts::TAU;
    close(turns(0), (250.0 + 60.0 - 200.0) / 40.0, 1e-3);
    close(turns(1), (250.0 - 60.0) / 40.0, 1e-3);
    close(turns(2), 15.0 / 8.0, 1e-3);
}

#[test]
fn homing_finds_the_endstops_within_a_step_every_time() {
    let mut r = Rig::example(|_| ());
    let mut found = Vec::new();
    for _ in 0..3 {
        r.home(X, "x_endstop", 330.0);
        r.home(Y, "y_endstop", 335.0);
        let [x, y, _] = exact(&mut r);
        close(x, 330.0, 0.0063);
        close(y, 335.0, 0.0063);
        found.push((x, y));
        r.go([165.0, 165.0, r.position()[2]], 200.0, 3000.0);
    }
    let [x, y, _] = exact(&mut r);
    close(x, 165.0, 0.013);
    close(y, 165.0, 0.013);
    assert!(found.iter().all(|f| (f.0 - found[1].0).abs() < 0.0063), "{found:?}");
}

#[test]
fn twenty_probes_agree_within_two_microns() {
    let mut r = Rig::example(|c| c.gantry.start_xy = [165.0, 165.0]);
    r.set_position([165.0, 165.0, 30.0]);
    let first = r.probe();
    let found: Vec<f64> = (0..20)
        .map(|i| {
            // Other traffic at odd moments must not matter.
            r.m.temperature(r.t + 137 * i, 0);
            r.go([165.0, 165.0, first + 3.0], 10.0, 350.0);
            r.probe()
        })
        .collect();
    let (lo, hi) = found.iter().fold((f64::MAX, f64::MIN), |(l, h), z| (l.min(*z), h.max(*z)));
    assert!(hi - lo <= 0.002, "spread {} in {found:?}", hi - lo);
}

/// Off unless a build file asks for it: the roughness of a real probe.
#[test]
fn touch_noise_is_the_size_asked_for() {
    let mut r = Rig::example(|c| {
        c.gantry.start_xy = [165.0, 165.0];
        c.tap.touch_spread_mm = 0.02;
        c.tap.first_touch_mm = 0.2;
    });
    r.set_position([165.0, 165.0, 30.0]);
    let first = r.probe();
    let rest: Vec<f64> = (0..200)
        .map(|_| {
            r.go([165.0, 165.0, first + 3.0], 10.0, 350.0);
            r.probe()
        })
        .collect();
    let mean = rest.iter().sum::<f64>() / 200.0;
    let sd = (rest.iter().map(|z| (z - mean).powi(2)).sum::<f64>() / 200.0).sqrt();
    assert!((sd - 0.02).abs() < 0.004, "{sd}");
    // The first touch at a new spot reads low.
    assert!((mean - first - 0.2).abs() < 0.07, "{}", mean - first);
}

/// A real probe mostly repeats, with a stray touch now and then.
#[test]
fn some_touches_go_astray() {
    let mut r = Rig::example(|c| {
        c.gantry.start_xy = [165.0, 165.0];
        c.tap.touch_spread_mm = 0.005;
        c.tap.stray_share = 0.2;
        c.tap.stray_spread_mm = 0.1;
    });
    r.set_position([165.0, 165.0, 30.0]);
    let first = r.probe();
    let mut z: Vec<f64> = (0..300)
        .map(|_| {
            r.go([165.0, 165.0, first + 3.0], 10.0, 350.0);
            r.probe()
        })
        .collect();
    z.sort_by(f64::total_cmp);
    let middle = z[150];
    // 80% of the ordinary touches are within 1.28 deviations, and so are 5% of the strays.
    let near = z.iter().filter(|v| (*v - middle).abs() < 0.0064).count() as f64 / 300.0;
    assert!((near - 0.65).abs() < 0.08, "{near}");
    let far = z.iter().filter(|v| (*v - middle).abs() > 0.03).count() as f64 / 300.0;
    assert!((far - 0.2 * 0.764).abs() < 0.06, "{far}");
}

#[test]
fn asking_about_a_moment_just_past_leaves_out_later_steps() {
    let mut r = Rig::homed([165.0, 165.0, 10.0], |_| ());
    let mut seen: Vec<(Ns, f64)> = Vec::new();
    for _ in 0..20 {
        r.t += 7_000;
        for z in 2..6 {
            r.step(z, false);
        }
        seen.push((r.t, r.m.exact_xyz(r.t)[2]));
    }
    for (t, z) in &seen {
        assert_eq!(r.m.exact_xyz(*t)[2], *z);
        assert_eq!(r.m.exact_xyz(*t + 6_999)[2], *z);
    }
}

#[test]
fn tap_triggers_at_its_travel_below_a_tilted_bowl_of_a_bed() {
    let trigger = 1.5;
    for (x, y) in [(165.0, 165.0), (25.0, 25.0), (305.0, 40.0), (60.0, 290.0)] {
        // The gantry is tilted too: lowest at the back right.
        let corners = [12.0, 11.0, 9.0, 10.0];
        let mut r = Rig::example(|c| {
            c.bed = BedConfig { bowl_mm: 0.3, ..Default::default() };
            c.gantry.start_xy = [x, y];
            c.gantry.start_heights = corners;
        });
        r.set_position([x, y, 0.0]);
        let moved = r.probe();
        // The bed where the nozzle is, from the bowl's formula, on a 334 mm plate.
        let (u, v) = ((x - 167.0) / 167.0, (y - 167.0) / 167.0);
        let bed: f64 = 0.3 * (u * u + v * v);
        // The gantry there: linear between its corners.
        let (u, v) = ((x + 60.0) / 450.0, (y + 10.0) / 410.0);
        let gantry = corners[0] + u * (corners[3] - corners[0]) + v * (corners[1] - corners[0]);
        close(gantry + moved, bed - trigger, 0.0026);
    }
}

#[test]
fn the_nozzle_rests_on_the_bed_while_tap_lifts() {
    let mut r = Rig::homed([165.0, 165.0, 1.0], |_| ());
    r.go([165.0, 165.0, -1.0], 5.0, 350.0);
    let s = r.m.snapshot(r.t + 5_000_000);
    close(s.pose.xyz[2], 0.0, 1e-9);
    close(s.pose.tap, 1.0, 0.003);
    assert!(s.pose.gantry.iter().all(|g| (g + 1.0).abs() < 0.003));
    let tap = r.m.switch_id("tap").unwrap();
    assert!(!r.m.switch(r.t, tap));
    assert!(r.m.take_events().is_empty());
    // Past the end of Tap's travel it's a crash.
    r.go([165.0, 165.0, -5.0], 5.0, 350.0);
    assert!(r.m.switch(r.t, tap));
    assert_eq!(r.m.take_events()[0].kind, EventKind::HitBed);
}

/// Klipper's `quad_gantry_level`, with a stock Voron 2.4's settings.
/// Returns the points' range at each pass.
fn quad_gantry_level(r: &mut Rig) -> Vec<f64> {
    let mut ranges = Vec::new();
    const POINTS: [(f64, f64); 4] = [(25.0, 25.0), (25.0, 305.0), (305.0, 305.0), (305.0, 25.0)];
    const CORNERS: [(f64, f64); 2] = [(-60.0, -10.0), (390.0, 400.0)];
    let line = |(x1, y1): (f64, f64), (x2, y2): (f64, f64)| {
        let m = (y2 - y1) / (x2 - x1);
        move |x: f64| m * x + (y1 - m * x1)
    };
    for _ in 0..=10 {
        let z: Vec<f64> = POINTS
            .iter()
            .map(|(x, y)| {
                let up = [r.position()[0], r.position()[1], 10.0];
                r.go(up, 15.0, 350.0);
                r.go([*x, *y, 10.0], 300.0, 3000.0);
                r.probe()
            })
            .collect();
        let spread = z.iter().fold(f64::MIN, |a, b| a.max(*b)) - z.iter().fold(f64::MAX, |a, b| a.min(*b));
        ranges.push(spread);
        if spread < 0.01 {
            return ranges;
        }
        let h: Vec<f64> = z.iter().map(|z| 10.0 - z).collect();
        let front = line((POINTS[0].0, h[0]), (POINTS[3].0, h[3]));
        let rear = line((POINTS[1].0, h[1]), (POINTS[2].0, h[2]));
        let left = line((POINTS[0].1, front(CORNERS[0].0)), (POINTS[1].1, rear(CORNERS[0].0)));
        let right = line((POINTS[0].1, front(CORNERS[1].0)), (POINTS[1].1, rear(CORNERS[1].0)));
        let corner =
            [left(CORNERS[0].1), left(CORNERS[1].1), right(CORNERS[1].1), right(CORNERS[0].1)];
        let mean = corner.iter().sum::<f64>() / 4.0;
        for (i, c) in corner.iter().enumerate() {
            let adjust = mean - c;
            assert!(adjust.abs() < 10.0, "over max_adjust: {adjust}");
            // Klipper moves each Z motor by itself, then carries on as if nothing had moved.
            let steps = (adjust * 400.0).round() as i64;
            for _ in 0..steps.abs() {
                r.t += 250_000;
                r.step(2 + i, steps > 0);
            }
            r.zero[2 + i] -= steps as f64 / 400.0;
        }
    }
    panic!("never level");
}

#[test]
fn quad_gantry_level_levels_a_tilted_gantry() {
    // A plane, a twist, and more twist than the gantry can follow.
    for start in [[30.0, 31.4, 29.1, 27.7], [30.0, 31.4, 29.1, 30.6], [28.0, 31.0, 28.5, 31.5]] {
        let mut r = Rig::example(|c| {
            c.bed.mesh = None;
            c.gantry.start_heights = start;
        });
        let [x, y] = r.m.config().gantry.start_xy;
        // Homing Z only makes one corner's idea of zero right.
        r.set_position([x, y, 30.0]);
        let ranges = quad_gantry_level(&mut r);
        assert!(ranges.len() > 1, "it was tilted, so it can't have been level at once");
        let g = r.m.snapshot(r.t).pose.gantry;
        let mean = g.iter().sum::<f64>() / 4.0;
        println!("{start:?}: ranges {ranges:.4?}, corners {g:.3?}");
        // Each pass leaves about a tenth of the tilt, as real gantries do.
        assert!(ranges[1] / ranges[0] < 0.12, "{ranges:?}");
        assert!(ranges.len() <= 4, "{ranges:?}");
        for h in g {
            close(h, mean, 0.02);
        }
    }
}

#[test]
fn the_accelerometer_rings_at_reds_input_shaper_frequencies() {
    for (axis, hz) in [(0, 50.0), (1, 36.0)] {
        let mut r = Rig::homed([165.0, 165.0, 20.0], |_| ());
        let mut to = [165.0, 165.0, 20.0];
        to[axis] += 0.5;
        r.go(to, 100.0, 20_000.0);
        // Count upward zero crossings of the ringing after the move has stopped.
        let mut crossings: Vec<f64> = Vec::new();
        let mut last = 0.0;
        for i in 0..1000 {
            let t = r.t + 2_000_000 + i * 100_000;
            let a = r.m.accel(t)[axis] as f64;
            if i > 0 && last < 0.0 && a >= 0.0 {
                crossings.push(i as f64 - a / (a - last));
            }
            last = a;
        }
        let n = crossings.len() - 1;
        let period = (crossings[n] - crossings[0]) / n as f64 * 1e-4;
        // Damping of 0.06 lowers it by 0.2%.
        close(1.0 / period, hz, 0.01 * hz);
    }
}

#[test]
fn a_heavier_toolhead_rings_more_slowly_and_so_does_a_loose_belt() {
    let ring = |extra: f64, loose: bool| {
        let mut r = Rig::homed([165.0, 165.0, 20.0], |c| c.resonance.extra_mass_kg = extra);
        r.m.set_fault(0, "loose_belt", loose).unwrap();
        r.go([165.5, 165.0, 20.0], 100.0, 20_000.0);
        let mut signs = 0;
        let mut last = 0.0;
        for i in 0..2000 {
            let a = r.m.accel(r.t + 2_000_000 + i * 100_000)[0];
            signs += (last < 0.0 && a >= 0.0) as u32;
            last = a;
        }
        signs as f64 / 0.2
    };
    close(ring(0.0, false), 50.0, 5.1);
    // Four times the mass is half the frequency.
    close(ring(3.0 * 0.65, false), 24.7, 5.1);
    close(ring(0.0, true), 0.6 * 50.0, 5.1);
}

#[test]
fn at_rest_and_in_steady_acceleration_the_accelerometer_reads_true() {
    let mut r = Rig::homed([20.0, 165.0, 20.0], |_| ());
    assert_eq!(r.m.accel(r.t), [0.0, 0.0, 9.80665]);
    // 300 mm at 3 m/s^2: up for 0.316 s, down for as long. Average over the middle of each.
    let mut up = Vec::new();
    let t0 = r.t;
    r.go_until([320.0, 165.0, 20.0], 1e9, 3000.0, |r| {
        let s = (r.t - t0) as f64 * 1e-9;
        if (0.15..0.25).contains(&s) {
            // Midway between steps, which come about 10 us apart. Right after one, the belt is
            // half a step ahead.
            up.push(r.m.accel(r.t - 5_000)[0] as f64);
        }
        false
    });
    close(up.iter().sum::<f64>() / up.len() as f64, 3.0, 0.05);
}

#[test]
fn ringing_never_touches_the_exact_position() {
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    r.go([200.0, 100.0, 20.0], 300.0, 20_000.0);
    let believed = r.position();
    let mut most = 0.0f64;
    for i in 0..100 {
        let t = r.t + i * 1_000_000;
        assert_eq!(r.m.exact_xyz(t)[0], believed[0]);
        most = most.max((r.m.snapshot(t).pose.xyz[0] - believed[0]).abs());
    }
    assert!(most > 0.05, "it should ring visibly, not {most}");
}

#[test]
fn driving_into_the_frame_keeps_the_place_or_loses_steps_as_asked() {
    for skip in [false, true] {
        let mut r = Rig::homed([320.0, 165.0, 20.0], |c| c.torque.skip_steps = skip);
        r.go([348.0, 165.0, 20.0], 50.0, 3000.0);
        r.wait(0.2);
        close(exact(&mut r)[0], 333.0, 1e-9);
        assert_eq!(r.m.take_events()[0].kind, EventKind::HitFrame { axis: 'x' });
        r.go([320.0, 165.0, 20.0], 50.0, 3000.0);
        r.wait(0.2);
        let [x, y, _] = exact(&mut r);
        if skip {
            // About 15 mm lost, in whole electrical cycles of 0.8 mm.
            assert!(x < 307.5 && x > 304.0, "{x}");
            for m in [0, 1] {
                let lost = r.m.lost_steps(m);
                assert!(lost > 0 && lost % 4 == 0, "{lost}");
            }
            close((r.position()[0] - x) / 0.8, ((r.position()[0] - x) / 0.8).round(), 1e-6);
        } else {
            close(x, 320.0, 0.0063);
            assert_eq!(r.m.lost_steps(0), 0);
        }
        close(y, 165.0, 0.81);
    }
}

#[test]
fn normal_moves_dont_skip_and_absurd_ones_do() {
    for (accel, skips) in [(3000.0, false), (10_000.0, false), (150_000.0, true)] {
        let mut r = Rig::homed([100.0, 100.0, 20.0], |c| c.torque.skip_steps = true);
        r.go([200.0, 150.0, 20.0], 300.0, accel);
        r.go([100.0, 100.0, 20.0], 300.0, accel);
        r.wait(0.2);
        let lost = r.m.lost_steps(0) + r.m.lost_steps(1);
        assert_eq!(lost > 0, skips, "{lost} steps lost at {accel} mm/s^2");
    }
}

#[test]
fn motor_load_rises_from_cruising_to_accelerating_to_blocked() {
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    let mut accelerating = 0.0f32;
    let mut cruising = f32::MAX;
    let t0 = r.t;
    r.go_until([300.0, 100.0, 20.0], 100.0, 3000.0, |r| {
        let s = (r.t - t0) as f64 * 1e-9;
        let load = r.m.motor_load(r.t, 0);
        if s < 0.03 {
            accelerating = accelerating.max(load);
        } else if (0.8..1.5).contains(&s) {
            cruising = cruising.min(load);
        }
        false
    });
    assert!(cruising > 0.0 && cruising < accelerating && accelerating < 0.4,
        "{cruising} {accelerating}");
    r.go([345.0, 100.0, 20.0], 50.0, 3000.0);
    assert_eq!(r.m.motor_load(r.t, 0), 1.0);
    // The Z motors carry the gantry's weight.
    assert!(r.m.motor_load(r.t, 2) > 0.0);
}

#[test]
fn a_motor_that_is_off_ignores_steps_and_says_so() {
    let mut r = Rig::homed([165.0, 165.0, 20.0], |_| ());
    r.m.motor_power(r.t, 0, false, 0.0);
    let before = exact(&mut r);
    let steps = |r: &mut Rig, n: usize| {
        for _ in 0..n {
            r.t += 20_000;
            r.step(0, true);
        }
        r.m.take_events().len()
    };
    // Klipper's input shaper puts a few steps before the moment the driver comes on
    assert_eq!(steps(&mut r, 1000), 0);
    r.m.motor_power(r.t, 0, true, 0.8);
    r.m.motor_power(r.t, 0, false, 0.0);
    // One that stays off is reported, once
    assert_eq!(steps(&mut r, 10_000), 1);
    assert_eq!(steps(&mut r, 10_000), 0);
    assert_eq!(exact(&mut r), before);
}

#[test]
fn a_track_has_every_two_milliseconds_and_ends_on_the_frame() {
    let mut r = Rig::homed([100.0, 100.0, 20.0], |_| ());
    r.wait(0.0101);
    r.m.snapshot(r.t);
    let mut last_t = r.t - r.t % 2_000_000;
    let mut xs = Vec::new();
    let mut next = r.t + 16_000_000;
    r.go_until([200.0, 100.0, 20.0], 300.0, 5000.0, |r| {
        if r.t >= next {
            next += 16_700_000;
            let s = r.m.snapshot(r.t);
            assert_eq!(s.t % 2_000_000, 0);
            assert_eq!(s.track.len() as u64, (s.t - last_t) / 2_000_000);
            assert_eq!(s.track.last(), Some(&s.pose));
            last_t = s.t;
            xs.extend(s.track.iter().map(|p| p.xyz[0]));
        }
        false
    });
    assert!(xs.len() > 150);
    // Smooth: at most 0.6 mm between points at 300 mm/s, plus a little ringing.
    assert!(xs.windows(2).all(|w| w[1] - w[0] > -0.05 && w[1] - w[0] < 0.65));
    // A long quiet spell gives the same place over and over, but not without end.
    r.wait(60.0);
    let s = r.m.snapshot(r.t);
    assert!(s.track.len() <= 250);
}
