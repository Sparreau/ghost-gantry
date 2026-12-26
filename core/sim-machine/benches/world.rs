//! How much of one core the machine needs. `cargo bench -p sim-machine`

use sim_machine::{Machine, MachineConfig};
use sim_types::{Id, Ns, World};
use std::time::Instant;

/// Steps a second for A, B, the four Z motors and the extruder: 200,000 in all.
const RATES: [u64; 7] = [90_000, 80_000, 2_500, 2_500, 2_500, 2_500, 20_000];
const MICROSTEPS: [u16; 7] = [32, 32, 16, 16, 16, 16, 16];
const SECONDS: u64 = 60;

/// Every step for one second: when, which motor, and which way.
fn steps() -> Vec<(Ns, Id, bool)> {
    let mut all = Vec::new();
    for (m, rate) in RATES.iter().enumerate() {
        for i in 0..*rate {
            let t = (i * 1_000_000_000 + 500_000_000) / rate + m as u64;
            // Zigzag eight times a second, so the head stays on the bed. The extruder only pushes.
            let there = m == 6 || (t * 8 / 1_000_000_000).is_multiple_of(2);
            all.push((t, m as Id, there));
        }
    }
    all.sort_unstable();
    all
}

fn machine() -> Machine {
    let mut cfg = MachineConfig::example();
    cfg.heat.hotend_start_c = Some(255.0);
    cfg.heat.core_j_k = 1e9;
    cfg.heat.nozzle_j_k = 1e9;
    cfg.gantry.start_xy = [100.0, 100.0];
    cfg.gantry.start_heights = [0.3; 4];
    // Fast enough to melt all that the extruder pushes, and never jammed.
    cfg.filament.max_flow_mm3_s = 200.0;
    cfg.heat.toolhead_w = 0.0;
    cfg.heat.nozzle_to_toolhead = 0.0;
    let mut m = Machine::new(cfg).unwrap();
    let fan = m.fan_id("hotend_fan").unwrap();
    m.fan(0, fan, 1.0);
    m.snapshot(3600 * 1_000_000_000);
    for i in 0..7 {
        m.motor_power(3600 * 1_000_000_000, i, true, 0.9);
    }
    m
}

fn run(name: &str, busy: bool) {
    let steps = steps();
    let mut m = machine();
    let names = m.names();
    let t0: Ns = 3600 * 1_000_000_000;
    let mut bytes = 0;
    let clock = Instant::now();
    for s in 0..SECONDS {
        let base = t0 + s * 1_000_000_000;
        let (mut frame, mut poll) = (base, base);
        for (t, motor, up) in &steps {
            let t = base + t;
            if busy {
                // What the boards and the browser ask for while printing.
                if t >= poll {
                    poll += 1_000_000;
                    for i in 0..5 {
                        m.temperature(t, i);
                        m.switch(t, i);
                    }
                    m.motor_load(t, 0);
                    m.accel(t);
                }
                if t >= frame {
                    frame += 16_666_667;
                    let f = m.snapshot(t).frame(&names, true);
                    bytes += serde_json::to_string(&f).unwrap().len();
                }
            }
            m.step(t, *motor, *up == (*motor == 3 || *motor >= 5), MICROSTEPS[*motor as usize]);
        }
    }
    let spent = clock.elapsed().as_secs_f64();
    println!(
        "{name}: {:.2}% of one core, {:.0} ns a step, {} beads{}",
        100.0 * spent / SECONDS as f64,
        1e9 * spent / (SECONDS as f64 * steps.len() as f64),
        m.beads().snapshot().len(),
        if bytes > 0 { format!(", {} KB/s of frames", bytes as u64 / SECONDS / 1000) } else { String::new() }
    );
}

fn main() {
    println!("{} steps a second for {SECONDS} s", RATES.iter().sum::<u64>());
    run("steps alone", false);
    run("with 1 kHz polling of every sensor and 60 frames a second", true);
}
