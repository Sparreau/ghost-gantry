// The last few minutes of the simulator, kept so the page can pause, slow down and rewind.
import type { ChangerFrame, Driver, DisplayPicture, Frame, Hello, Laying, Moved, PrintStatus, RGBW, Tool } from './protocol.ts';

/** Everything known about one moment. `History.sample` fills in one of these and returns it; copy
 * what you want to keep. */
export interface LiveState {
  t: number;
  /** Rotor angles in radians. */
  motors: Record<string, number>;
  xyz: Float64Array;
  gantry: Float64Array;
  tap: number;
  temps: Record<string, number>;
  targets: Record<string, number>;
  /** 0 to 1 of full speed. */
  fans: Record<string, number>;
  /** Seconds of full speed each fan has turned for so far. Multiply by its top speed for turns. */
  fanRun: Record<string, number>;
  leds: Record<string, RGBW[]>;
  displays: Record<string, DisplayPicture>;
  /** Hertz of each beeper, or 0. */
  tones: Record<string, number>;
  print: PrintStatus;
  /** What each tool number holds, or last held on this plate. */
  tools: Record<string, Tool>;
  /** Null without a filament changer. */
  changer: ChangerFrame | null;
  /** Empty if the simulator doesn't say. */
  drivers: Record<string, Driver>;
  plate: number;
  /** Beads finished by now: draw this many. */
  beads: number;
  /** The bead still being laid. It runs from here to the nozzle. */
  laying: Laying | null;
  /** Where a print that came off the bed is now, or null while it's where it was laid. */
  moved: Moved | null;
}

/** Rows of numbers in time order, oldest dropped first. Column 0 is time. */
class Ring {
  readonly data: Float64Array;
  start = 0;
  count = 0;
  readonly width: number;
  readonly capacity: number;
  constructor(width: number, capacity: number) {
    this.width = width; this.capacity = capacity;
    this.data = new Float64Array(width * capacity);
  }
  /** Where row `i` begins, 0 being the oldest. */
  at(i: number): number { return ((this.start + i) % this.capacity) * this.width; }
  time(i: number): number { return this.data[this.at(i)]; }
  get last(): number { return this.count ? this.time(this.count - 1) : -Infinity; }
  push(): number {
    if (this.count === this.capacity) this.start = (this.start + 1) % this.capacity;
    else this.count++;
    return this.at(this.count - 1);
  }
  private hint = 0;
  /** Newest row at or before `t`, or 0. */
  find(t: number): number {
    const n = this.count;
    let h = Math.min(this.hint, n - 1);
    // Playback mostly moves by a row or two.
    for (let k = 0; k < 4; k++) {
      if (h >= 0 && this.time(h) <= t && (h + 1 >= n || this.time(h + 1) > t)) return (this.hint = h);
      h++;
      if (h >= n) break;
    }
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.time(mid) <= t) lo = mid; else hi = mid - 1;
    }
    return (this.hint = lo);
  }
}

/** Values that change now and then and can't be mixed: LEDs, pictures, texts. */
class Changes<T> {
  private times: number[] = [];
  private values: T[] = [];
  push(t: number, v: T) { this.times.push(t); this.values.push(v); }
  at(t: number): T | undefined {
    let lo = 0, hi = this.times.length - 1;
    if (hi < 0) return undefined;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.times[mid] <= t) lo = mid; else hi = mid - 1;
    }
    return this.values[lo];
  }
  /** Drops what no moment after `t` can need. */
  forget(t: number) {
    let n = 0;
    while (n + 1 < this.times.length && this.times[n + 1] <= t) n++;
    if (n > 256) { this.times.splice(0, n); this.values.splice(0, n); }
  }
  get size() { return this.times.length; }
}

export interface HistoryOptions {
  /** How far back to keep. Default 300. */
  seconds?: number;
  /** Most position samples a second to make room for. Default 500. */
  samplesPerSecond?: number;
  framesPerSecond?: number;
}

const LAYING = 9; // one flag, then the eight numbers
const MOVED = 4; // the first bead that moved, or -1; x, y, turn

export class History {
  readonly motors: readonly string[];
  readonly sensors: readonly string[];
  readonly heaters: readonly string[];
  readonly fans: readonly string[];
  readonly seconds: number;
  /** Frames taken in, and frames ignored because time hadn't moved. */
  readonly stats = { frames: 0, repeats: 0 };
  private readonly fast: Ring;
  private readonly slow: Ring;
  private readonly leds = new Changes<Record<string, RGBW[]>>();
  private readonly displays = new Changes<Record<string, DisplayPicture>>();
  private readonly tones = new Changes<Record<string, number>>();
  private readonly print = new Changes<PrintStatus>();
  private readonly tools = new Changes<Record<string, Tool>>();
  private readonly changer = new Changes<ChangerFrame>();
  private readonly drivers = new Changes<Record<string, Driver>>();
  private readonly known: { temps: Record<string, number>; targets: Record<string, number>; fans: Record<string, number>; leds: Record<string, RGBW[]>; displays: Record<string, DisplayPicture>; plate: number; beads: number };
  private readonly out: LiveState;

  constructor(hello: Pick<Hello, 'motors' | 'sensors' | 'heaters' | 'fans'>, options: HistoryOptions = {}) {
    this.motors = hello.motors; this.sensors = hello.sensors; this.heaters = hello.heaters; this.fans = hello.fans;
    this.seconds = options.seconds ?? 300;
    this.fast = new Ring(1 + 3 + 4 + 1 + this.motors.length, Math.ceil(this.seconds * (options.samplesPerSecond ?? 500) * 1.15)); // frames can fall between samples
    this.slow = new Ring(3 + LAYING + MOVED + this.sensors.length + this.heaters.length + 2 * this.fans.length, Math.ceil(this.seconds * (options.framesPerSecond ?? 60) * 1.1));
    this.known = { temps: {}, targets: {}, fans: {}, leds: {}, displays: {}, plate: 0, beads: 0 };
    const zeros = (names: readonly string[]) => Object.fromEntries(names.map((n) => [n, 0]));
    this.out = {
      t: 0, motors: zeros(this.motors), xyz: new Float64Array(3), gantry: new Float64Array(4), tap: 0, temps: zeros(this.sensors), targets: zeros(this.heaters),
      fans: zeros(this.fans), fanRun: zeros(this.fans), leds: {}, displays: {}, tones: {}, print: { state: 'unknown' }, tools: {}, changer: null, drivers: {}, plate: 0, beads: 0, laying: null, moved: null,
    };
  }

  get empty(): boolean { return this.slow.count === 0; }
  /** Oldest and newest moments that can be shown. */
  get oldest(): number { return this.empty ? 0 : Math.max(this.fast.time(0), this.slow.time(0), this.fast.last - this.seconds); }
  get newest(): number { return this.empty ? 0 : this.fast.last; }
  get samples(): number { return this.fast.count; }

  push(f: Frame): boolean {
    const last = this.slow.last;
    if (!(f.t > last)) { this.stats.repeats++; return false; }
    this.stats.frames++;
    const T = f.track;
    if (T && T.xyz.length) {
      const n = T.xyz.length;
      for (let i = 0; i < n - 1; i++) {
        const t = f.t - (n - 1 - i) * T.dt;
        // Never step back over what's already here, nor crowd it.
        if (t <= this.fast.last + T.dt * 0.25) continue;
        const o = this.fast.push(), D = this.fast.data;
        D[o] = t;
        for (let k = 0; k < 3; k++) D[o + 1 + k] = T.xyz[i][k];
        for (let k = 0; k < 4; k++) D[o + 4 + k] = T.gantry[i][k];
        D[o + 8] = T.tap[i];
        for (let k = 0; k < this.motors.length; k++) D[o + 9 + k] = T.motors[this.motors[k]]?.[i] ?? f.motors[this.motors[k]] ?? 0;
      }
    }
    if (f.t > this.fast.last) {
      const o = this.fast.push(), D = this.fast.data;
      D[o] = f.t;
      for (let k = 0; k < 3; k++) D[o + 1 + k] = f.xyz[k];
      for (let k = 0; k < 4; k++) D[o + 4 + k] = f.gantry[k];
      D[o + 8] = f.tap;
      for (let k = 0; k < this.motors.length; k++) D[o + 9 + k] = f.motors[this.motors[k]] ?? 0;
    }

    const K = this.known;
    const before = { ...K.fans };
    if (f.temps) Object.assign(K.temps, f.temps);
    if (f.targets) Object.assign(K.targets, f.targets);
    if (f.fans) Object.assign(K.fans, f.fans);
    if (f.beads !== undefined) K.beads = f.beads;
    if (f.plate !== undefined) K.plate = f.plate;
    if (f.leds) { K.leds = { ...K.leds, ...f.leds }; this.leds.push(f.t, K.leds); }
    if (f.displays) { K.displays = { ...K.displays, ...f.displays }; this.displays.push(f.t, K.displays); }
    if (f.tones) this.tones.push(f.t, f.tones);
    if (f.print) this.print.push(f.t, f.print);
    if (f.tools) this.tools.push(f.t, f.tools);
    if (f.changer) this.changer.push(f.t, f.changer);
    if (f.drivers) this.drivers.push(f.t, f.drivers);

    const prev = this.slow.count ? this.slow.at(this.slow.count - 1) : -1;
    const o = this.slow.push(), D = this.slow.data;
    let c = o;
    D[c++] = f.t; D[c++] = K.beads; D[c++] = K.plate;
    // Nothing to draw if it has no size yet.
    D[c] = f.laying && f.laying[3] > 0 && f.laying[4] > 0 ? 1 : 0;
    for (let k = 0; k < 8; k++) D[c + 1 + k] = f.laying?.[k] ?? 0;
    c += LAYING;
    D[c++] = f.moved?.from ?? -1; D[c++] = f.moved?.x ?? 0; D[c++] = f.moved?.y ?? 0; D[c++] = f.moved?.turn ?? 0;
    for (const n of this.sensors) D[c++] = K.temps[n] ?? 0;
    for (const n of this.heaters) D[c++] = K.targets[n] ?? 0;
    for (const n of this.fans) D[c++] = K.fans[n] ?? 0;
    const dt = prev >= 0 ? f.t - last : 0;
    for (const n of this.fans) {
      D[c] = (prev >= 0 ? D[prev + (c - o)] : 0) + (((before[n] ?? 0) + (K.fans[n] ?? 0)) / 2) * dt;
      c++;
    }
    if ((this.stats.frames & 1023) === 0) {
      const old = this.oldest;
      this.leds.forget(old); this.displays.forget(old); this.tones.forget(old); this.print.forget(old); this.tools.forget(old); this.changer.forget(old); this.drivers.forget(old);
    }
    return true;
  }

  /** The state at time `t`, held at either end of what's known. Reuses one object. */
  sample(t: number): LiveState {
    const S = this.out;
    if (this.empty) return S;
    t = Math.min(this.newest, Math.max(this.oldest, t));
    S.t = t;

    const F = this.fast, D = F.data;
    const i = F.find(t), a = F.at(i), b = i + 1 < F.count ? F.at(i + 1) : a;
    const ta = D[a], gap = D[b] - ta;
    const u = gap > 0 ? Math.min(1, (t - ta) / gap) : 0;
    // A smooth curve through the neighbors: speed changes gently instead of in steps, which shows
    // in slow motion. Across a gap in the data, just go straight.
    const smooth = gap > 0 && gap < 0.05 && i > 0 && i + 2 < F.count;
    const p = smooth ? F.at(i - 1) : a, q = smooth ? F.at(i + 2) : b;
    let h00 = 1 - u, h01 = u, ka = 0, kb = 0;
    if (smooth) {
      const u2 = u * u, u3 = u2 * u;
      h00 = 2 * u3 - 3 * u2 + 1; h01 = 1 - h00;
      ka = ((u3 - 2 * u2 + u) * gap) / Math.max(gap, D[b] - D[p]);
      kb = ((u3 - u2) * gap) / Math.max(gap, D[q] - D[a]);
    }
    const mix = (c: number) => h00 * D[a + c] + h01 * D[b + c] + ka * (D[b + c] - D[p + c]) + kb * (D[q + c] - D[a + c]);
    S.xyz[0] = mix(1); S.xyz[1] = mix(2); S.xyz[2] = mix(3);
    S.gantry[0] = mix(4); S.gantry[1] = mix(5); S.gantry[2] = mix(6); S.gantry[3] = mix(7);
    S.tap = Math.max(0, mix(8));
    for (let k = 0; k < this.motors.length; k++) S.motors[this.motors[k]] = mix(9 + k);

    const W = this.slow, E = W.data;
    const j = W.find(t), c0 = W.at(j), c1 = j + 1 < W.count ? W.at(j + 1) : c0;
    const span = E[c1] - E[c0], v = span > 0 ? Math.min(1, (t - E[c0]) / span) : 0;
    S.beads = E[c0 + 1]; S.plate = E[c0 + 2];
    let c = 3;
    if (E[c0 + c]) {
      const L = (S.laying ??= [0, 0, 0, 0, 0, 0, 0, 0]);
      for (let k = 0; k < 8; k++) L[k] = E[c0 + c + 1 + k];
    } else S.laying = null;
    c += LAYING;
    if (E[c0 + c] >= 0) {
      const M = (S.moved ??= { from: 0, x: 0, y: 0, turn: 0 }), w = E[c1 + c] === E[c0 + c] ? v : 0, at = (k: number) => E[c0 + c + k] + (E[c1 + c + k] - E[c0 + c + k]) * w;
      M.from = E[c0 + c]; M.x = at(1); M.y = at(2); M.turn = at(3);
    } else S.moved = null;
    c += MOVED;
    for (const n of this.sensors) { S.temps[n] = E[c0 + c] + (E[c1 + c] - E[c0 + c]) * v; c++; }
    for (const n of this.heaters) S.targets[n] = E[c0 + c++];
    for (const n of this.fans) { S.fans[n] = E[c0 + c] + (E[c1 + c] - E[c0 + c]) * v; c++; }
    for (const n of this.fans) { S.fanRun[n] = E[c0 + c] + (E[c1 + c] - E[c0 + c]) * v; c++; }
    S.leds = this.leds.at(t) ?? S.leds;
    S.displays = this.displays.at(t) ?? S.displays;
    S.tones = this.tones.at(t) ?? S.tones;
    S.print = this.print.at(t) ?? S.print;
    S.tools = this.tools.at(t) ?? S.tools;
    S.changer = this.changer.at(t) ?? S.changer;
    S.drivers = this.drivers.at(t) ?? S.drivers;
    return S;
  }

  /** What `sample` gave last. */
  get shown(): LiveState { return this.out; }

  /** Every motor's angle at `t`, then how far Tap is lifted. Leaves what `sample` gave alone. */
  turned(t: number, out: Float64Array): void {
    const F = this.fast, D = F.data, i = F.find(Math.min(this.newest, Math.max(this.oldest, t))), a = F.at(i), b = i + 1 < F.count ? F.at(i + 1) : a;
    const u = D[b] > D[a] ? Math.min(1, Math.max(0, (t - D[a]) / (D[b] - D[a]))) : 0, n = this.motors.length;
    for (let k = 0; k < n; k++) out[k] = D[a + 9 + k] + (D[b + 9 + k] - D[a + 9 + k]) * u;
    out[n] = D[a + 8] + (D[b + 8] - D[a + 8]) * u;
  }

  /** A few numbers over the whole buffer, for drawing a scrub bar. */
  *overview(steps: number): Generator<{ t: number; z: number; beads: number }> {
    if (this.empty) return;
    const a = this.oldest, b = this.newest;
    for (let i = 0; i < steps; i++) {
      const t = a + ((b - a) * i) / Math.max(1, steps - 1);
      yield { t, z: this.fast.data[this.fast.at(this.fast.find(t)) + 3], beads: this.slow.data[this.slow.at(this.slow.find(t)) + 1] };
    }
  }
}
