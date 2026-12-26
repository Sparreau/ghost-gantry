// Makes the printer's sound out of numbers, a little at a time. It knows nothing of the browser, so
// tests can run it too; worklet.ts runs it in the browser's audio thread.
//
// The pitches are the real ones: they come from how fast each motor and fan turns. How loud and how
// harsh each part sounds is a GUESS, made without a recording to compare with. All of those numbers
// are in LOUD, OVERTONES and BLADES.

/** What sounds for `seconds`. Motors are in `steps` equal parts, so that a pitch can slide. */
export interface Block {
  seconds: number;
  steps: number;
  /** For each part, each motor's turns per second of the printer's time. Its sign doesn't matter. */
  motors: Float32Array;
  /** Each motor's loudness, 0 to 1. */
  gains: Float32Array;
  /** Turns per second of each fan, in the printer's time. */
  fans: Float32Array;
  /** Hertz of each beeper, or 0. */
  tones: Float32Array;
  /** Printer seconds that pass in one second here. 0.1 plays everything ten times lower. */
  rate: number;
  /** When the probe clicks, in seconds from the start. */
  clicks: number[];
}

/** A stepper with 1.8 degree steps goes through its magnetic cycle, four full steps, 50 times a turn. */
export const CYCLES_PER_TURN = 50;

/** GUESS: loudness of a motor, a fan's air and blades at 100 turns a second, a beeper and the probe. */
const LOUD = { motor: 0.12, air: 0.1, blades: 0.012, beeper: 0.12, click: 0.35 };
/** GUESS: how strong a motor's cycle and its 2nd, 3rd... multiples are. The 4th is the full steps. */
const OVERTONES = [1, 0.4, 0.15, 0.35, 0.06, 0.05];
/** A buzzer is switched on and off, a square wave. */
const SQUARE = [1, 0, 1 / 3, 0, 1 / 5, 0];
/** GUESS: blades of a fan. */
const BLADES = 7;

/** Samples between changes. Everything slides from one to the next, so none can be heard. */
const STEP = 32;
/** Seconds kept waiting, because the page draws at an uneven pace: at least this, and two pictures' worth. */
const WAITING = 0.04;
const MOST = 0.25;

const TABLE = 4096, SINE = Float32Array.from({ length: TABLE + 1 }, (_, i) => Math.sin((i / TABLE) * 2 * Math.PI));

/** GUESS: how well the frame and panels carry a pitch to the ear. Little below 60 Hz, a hum around 250. */
const carried = (hz: number) => {
  const low = (hz * hz) / (hz * hz + 70 * 70), high = 1 / (1 + (hz / 3500) ** 2), hum = 1 + 1.2 * Math.exp(-(((hz - 250) / 120) ** 2));
  return low * high * hum;
};

/** One pitch and its multiples. */
class Voice {
  private phase = 0;
  private hz = 0;
  private readonly now: Float32Array;
  private readonly multiples: readonly number[];
  constructor(multiples: readonly number[]) { this.multiples = multiples; this.now = new Float32Array(multiples.length); }

  /** `strong` is the loudness of a pitch before it's slowed down or sped up by `rate`. */
  add(out: Float32Array, at: number, n: number, rate: number, hz: number, loud: number, strong: ((hz: number) => number) | null, sampleRate: number): void {
    hz = Math.abs(hz);
    const played = hz * rate, before = loud > 0 && this.hz > 0 ? this.hz : played, turn = 1 / sampleRate;
    let any = false;
    for (let k = 0; k < this.multiples.length; k++) {
      const f = played * (k + 1), heard = Math.min(1, Math.max(0, (14000 - f) / 4000)) * (played > 0 ? 1 : 0);
      const want = loud * this.multiples[k] * heard * (strong ? strong(hz * (k + 1)) : 1), from = this.now[k], slope = (want - from) / n;
      if (from < 1e-6 && want < 1e-6) { this.now[k] = 0; continue; }
      any = true;
      let g = from;
      // Phase from the start of this stretch, with the pitch sliding from `before` to `played`
      for (let i = 0; i < n; i++) {
        g += slope;
        const turned = this.phase + turn * (before * i + ((played - before) * i * i) / (2 * n));
        let p = turned * (k + 1); p = (p - Math.floor(p)) * TABLE;
        const j = p | 0; out[at + i] += g * (SINE[j] + (SINE[j + 1] - SINE[j]) * (p - j));
      }
      this.now[k] = want;
    }
    this.phase += turn * n * (before + played) / 2;
    this.phase -= Math.floor(this.phase);
    this.hz = any ? played : 0;
  }
}

/** Air: noise, higher and louder the faster the fan. */
class Air {
  private low = 0; private band = 0; private loud = 0; private seed: number;
  constructor(seed: number) { this.seed = seed; }
  add(out: Float32Array, at: number, n: number, rate: number, turns: number, sampleRate: number): void {
    const want = rate > 0 ? LOUD.air * Math.min(2.5, (turns / 100) ** 2) : 0;
    if (want < 1e-6 && this.loud < 1e-6) { this.loud = 0; return; }
    const f = 2 * Math.sin(Math.PI * Math.min(0.15, ((250 + turns * 7) * Math.min(4, rate)) / sampleRate)), slope = (want - this.loud) / n;
    for (let i = 0; i < n; i++) {
      this.seed = (Math.imul(this.seed, 1664525) + 1013904223) | 0;
      this.loud += slope;
      this.low += f * this.band;
      this.band += f * (this.seed / 2 ** 31 - this.low - 1.4 * this.band);
      out[at + i] += this.loud * this.band;
    }
  }
}

export class Synth {
  /** 0 to 1. */
  volume = 1;
  private loud = 0;
  private readonly rate: number;
  private queue: Block[] = [];
  /** Seconds of the first block already played. */
  private played = 0;
  private running = false;
  private spare = WAITING;
  private motors: Voice[] = [];
  private blades: Voice[] = [];
  private air: Air[] = [];
  private beepers: Voice[] = [];
  private clicks: { age: number }[] = [];
  /** Samples left over from the last step. */
  private readonly ready = new Float32Array(STEP);
  private left = 0;

  constructor(sampleRate: number) { this.rate = sampleRate; }

  /** Seconds waiting to be played. */
  get waiting(): number { let s = -this.played; for (const b of this.queue) s += b.seconds; return Math.max(0, s); }

  push(b: Block): void {
    if (!(b.seconds > 0)) return;
    this.queue.push(b);
    this.spare += (Math.min(0.2, Math.max(WAITING, b.seconds * 2)) - this.spare) * 0.1;
    while (this.queue.length > 1 && this.waiting > MOST) { this.queue.shift(); this.played = 0; }
  }

  /** Forget what's waiting: silence, after a slide of a few milliseconds. */
  clear(): void { this.queue = []; this.played = 0; this.running = false; }

  render(out: Float32Array): void {
    let at = 0;
    while (at < out.length) {
      if (!this.left) { this.step(); this.left = STEP; }
      const n = Math.min(this.left, out.length - at);
      out.set(this.ready.subarray(STEP - this.left, STEP - this.left + n), at);
      this.left -= n; at += n;
    }
  }

  private step(): void {
    const out = this.ready, n = STEP, sr = this.rate; out.fill(0);
    if (!this.running && this.waiting >= this.spare * 0.6) this.running = true;
    let b: Block | undefined = this.running ? this.queue[0] : undefined;
    if (b) {
      const ahead = this.waiting - this.spare, dt = (n / sr) * (1 + Math.min(0.5, Math.max(-0.1, ahead * 4))), from = this.played;
      this.played += dt;
      for (const c of b.clicks) if (c >= from && c < this.played) this.clicks.push({ age: 0 });
      while (this.queue.length && this.played >= this.queue[0].seconds) {
        this.played -= this.queue.shift()!.seconds;
        for (const c of this.queue[0]?.clicks ?? []) if (c < this.played) this.clicks.push({ age: 0 });
      }
      if (!this.queue.length) { this.played = 0; this.running = false; }
      b = this.queue[0] ?? b;
    }
    const part = b ? Math.min(b.steps - 1, Math.floor((this.played / b.seconds) * b.steps)) : 0, m = b?.gains.length ?? 0, rate = b?.rate ?? 0;
    while (this.motors.length < m) this.motors.push(new Voice(OVERTONES));
    while (this.blades.length < (b?.fans.length ?? 0)) { this.blades.push(new Voice([1, 0.3])); this.air.push(new Air(this.air.length * 7919 + 1)); }
    while (this.beepers.length < (b?.tones.length ?? 0)) this.beepers.push(new Voice(SQUARE));
    this.motors.forEach((v, i) => v.add(out, 0, n, rate, b && i < m ? b.motors[part * m + i] * CYCLES_PER_TURN : 0, b && i < m ? b.gains[i] * LOUD.motor : 0, carried, sr));
    this.blades.forEach((v, i) => { const t = b?.fans[i] ?? 0; v.add(out, 0, n, rate, t * BLADES, LOUD.blades * Math.min(2, t / 100), null, sr); });
    this.air.forEach((a, i) => a.add(out, 0, n, rate, b?.fans[i] ?? 0, sr));
    this.beepers.forEach((v, i) => { const hz = b?.tones[i] ?? 0; v.add(out, 0, n, rate, hz, hz > 0 ? LOUD.beeper : 0, null, sr); });
    for (const c of this.clicks) for (let i = 0; i < n; i++, c.age++) {
      const t = c.age / sr;
      out[i] += LOUD.click * Math.exp(-t / 0.003) * (Math.sin(2 * Math.PI * 1900 * t) + 0.5 * Math.sin(2 * Math.PI * 4300 * t));
    }
    this.clicks = this.clicks.filter((c) => c.age < sr * 0.03);
    // Many parts at once may add up to too much: it's rounded off, never cut
    const slope = (this.volume - this.loud) / n;
    for (let i = 0; i < n; i++) { this.loud += slope; out[i] = Math.tanh(out[i] * 2) * this.loud; }
    this.loud = this.volume;
  }
}
