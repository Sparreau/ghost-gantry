// Works out what a stretch of the printer's time sounds like, from what the page keeps of it.
import type { History, LiveState } from '../live/history.ts';
import type { Block } from './synth.ts';

/** The page moves on about 60 times a second. This many parts of each make a pitch slide smoothly. */
const PARTS = 4;
/** Tap has let go of its magnets by this much, in mm, and is home again under half of it. */
const OPEN = 0.05;

/** GUESS: the four Z motors turn slowly under a steady load, and stand on rubber feet. */
const share = (motor: string) => (/^stepper_z/.test(motor) ? 0.5 : 1);

export class Listener {
  private open = false;
  private at: Float64Array[] = [];

  /** From `t - step` to `t`, which took `seconds` on this PC, at `rate` times the printer's speed. */
  block(h: History, s: LiveState, tops: Record<string, number>, step: number, seconds: number, rate: number): Block {
    const M = h.motors, n = M.length, t = s.t, motors = new Float32Array(PARTS * n), clicks: number[] = [], still = step === 0;
    while (this.at.length <= PARTS) this.at.push(new Float64Array(0));
    for (let k = 0; k <= PARTS; k++) {
      if (this.at[k].length !== n + 1) this.at[k] = new Float64Array(n + 1);
      if (!still) h.turned(t - step + (step * k) / PARTS, this.at[k]);
    }
    if (!still) for (let k = 0; k < PARTS; k++) {
      const a = this.at[k], b = this.at[k + 1], turns = PARTS / (step * 2 * Math.PI);
      for (let i = 0; i < n; i++) motors[k * n + i] = Math.abs((b[i] - a[i]) * turns);
      const open = this.open ? b[n] > OPEN / 2 : b[n] > OPEN;
      if (open !== this.open) { this.open = open; clicks.push((seconds * k) / PARTS); }
    }
    return {
      seconds, steps: PARTS, motors, clicks, rate: still ? 0 : Math.abs(rate),
      gains: Float32Array.from(M, (m) => (s.drivers[m]?.on === false ? 0 : share(m) * Math.min(1.5, 0.4 + 0.75 * (s.drivers[m]?.run ?? 0.8)))),
      fans: Float32Array.from(h.fans, (f) => (s.fans[f] ?? 0) * (tops[f] ?? 100)),
      tones: Float32Array.from(Object.values(s.tones)),
    };
  }
}
