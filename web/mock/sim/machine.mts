// The mock printer: a simple Voron 2.4 330 running a whole job, one 2 ms step at a time. It stands
// in for core/simd, so it keeps to the same contract and conventions, not the same physics.
import { duration, plan, travel, type Move, type PlannedMove } from './planner.mts';
import { SLICING, feed, layer, layers, purgeLine, type Slicing } from './slicer.mts';
import { Screen } from './screen.mts';

export const DT = 0.002;
const TAU = Math.PI * 2;
export const MOTORS = ['stepper_x', 'stepper_y', 'stepper_z', 'stepper_z1', 'stepper_z2', 'stepper_z3', 'extruder'];
export const FANS = ['fan', 'hotend_fan', 'controller_fan', 'bedfan1'];
/** Where the corner heights are measured, from a 330's quad_gantry_level. */
export const CORNERS: [number, number][] = [[-60, -10], [-60, 400], [390, 400], [390, -10]];
const TRIGGER = 1.74;

export interface BeadRecord { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number; w: number; h: number; temp: number; tool: number; kind: number }

type Step =
  | { do: 'path'; moves: PlannedMove[] }
  | { do: 'corners'; by: number[]; speed: number }
  | { do: 'touch'; speed: number }
  | { do: 'wait'; until: () => boolean };

/** Bands of the second color, 1.2 mm in every 4. */
export const toolFor = (n: number) => (n % 20 >= 14 ? 1 : 0);

export interface MockOptions { slicing?: Partial<Slicing>; color?: string }

export class MockMachine {
  t = 0;
  /** Commanded position; Z as if the gantry were level. */
  pos: [number, number, number] = [150, 140, 20];
  /** How far each corner is from where it should be. Leveling takes these to zero. */
  off = [1.9, -1.2, -2.6, 0.8];
  e = 0;
  tap = 0;
  temps = { extruder: 24.6, heater_bed: 24.1, chamber: 24.3 };
  targets = { extruder: 0, heater_bed: 0 };
  fans: Record<string, number> = Object.fromEntries(FANS.map((f) => [f, 0]));
  private wanted: Record<string, number> = Object.fromEntries(FANS.map((f) => [f, 0]));
  leds: Record<string, [number, number, number, number][]> = {};
  picture = '';
  stage = 'Starting';
  state: 'standby' | 'printing' | 'paused' | 'complete' | 'error' = 'standby';
  message = '';
  progress = 0;
  layerNumber = 0;
  plate = 1;
  beads: BeadRecord[] = [];
  laying: { from: [number, number, number]; w: number; h: number; kind: number } | null = null;
  tools: Record<string, { material: string; color: string; loaded: boolean }>;
  /** The tool number in the hotend. */
  tool = 0;
  knob = 0;
  readonly slicing: Slicing;
  private readonly zero: number[];
  private job: Generator<Step>;
  private now: Step | null = null;
  private index = 0;
  private spent = 0;
  private cornerDone = 0;
  private ledTick = 0;
  private halted = false;

  constructor(options: MockOptions = {}) {
    this.slicing = { ...SLICING, ...options.slicing };
    this.tools = { 0: { material: 'ABS', color: options.color ?? '#b3202a', loaded: true }, 1: { material: 'ABS', color: '#e6e1d6', loaded: true } };
    this.zero = [this.pos[0] + this.pos[1], this.pos[0] - this.pos[1], ...this.off.map((o) => this.pos[2] + o), 0];
    this.job = this.print();
    this.lights(); this.draw();
  }

  // Commands from the page.

  stop() {
    this.halted = true; this.state = 'error'; this.message = 'Emergency stop pressed'; this.stage = 'Stopped';
    this.targets.extruder = this.targets.heater_bed = 0; this.laying = null;
    for (const f of ['fan', 'bedfan1']) this.wanted[f] = 0;
  }
  restart() {
    this.halted = false; this.now = null; this.message = ''; this.clearBed();
    this.off = [1.9, -1.2, -2.6, 0.8];
    this.job = this.print();
  }
  clearBed() {
    this.plate++; this.beads = []; this.laying = null;
    this.tools = Object.fromEntries(Object.entries(this.tools).filter(([, t]) => t.loaded));
  }

  // The job.

  private *print(): Generator<Step> {
    this.state = 'printing'; this.progress = 0; this.layerNumber = 0; this.tool = 0;
    this.stage = 'Homing';
    this.targets.heater_bed = 100; this.targets.extruder = 150; this.wanted.bedfan1 = 0.3; this.wanted.controller_fan = 0.65;
    yield this.wait(0.6);
    yield this.path([{ to: [this.pos[0], this.pos[1], this.pos[2] + 10], speed: 15 }]);
    // Klipper homes each axis twice, the second time slowly.
    for (const [axis, end] of [[1, 335], [0, 327]] as const) {
      const p = (v: number): [number, number, number] => { const q = [...this.pos] as [number, number, number]; q[axis] = v; return q; };
      yield this.path([{ to: p(end), speed: 100 }]);
      yield this.path([{ to: p(end - 5), speed: 50 }]);
      yield this.path([{ to: p(end), speed: 25 }]);
    }
    yield* this.homeZ();
    this.stage = 'Heating';
    yield this.path([{ to: [175, 175, 25], speed: 300 }]);
    yield this.until(() => this.temps.extruder > 145 && this.temps.heater_bed > 60);

    this.stage = 'Leveling';
    const spots: [number, number][] = [[25, 25], [25, 305], [305, 305], [305, 25]];
    for (let round = 0; round < 3; round++) {
      const height: number[] = [];
      for (const [x, y] of spots) {
        yield this.path([{ to: [x, y, 10], speed: 300 }]);
        let sum = 0;
        for (let k = 0; k < 2; k++) {
          yield { do: 'touch', speed: 10 };
          sum += this.pos[2] / 2;
          yield this.path([{ to: [x, y, this.pos[2] + 3], speed: 10 }]);
        }
        height.push(-TRIGGER - sum);
      }
      yield this.path([{ to: [175, 175, 10], speed: 300 }]);
      const by = this.off.map((o) => -o * (round < 2 ? 0.985 : 1));
      const worst = Math.max(...height) - Math.min(...height);
      this.message = `Probe points within ${worst.toFixed(3)} mm`;
      yield { do: 'corners', by, speed: 5 };
      if (Math.max(...this.off.map(Math.abs)) < 0.01) break;
    }
    this.off = [0, 0, 0, 0];
    yield* this.homeZ();

    this.stage = 'Heating';
    this.targets.extruder = 250;
    yield this.path([{ to: [12, 12, 20], speed: 300 }]);
    yield this.until(() => this.temps.extruder > 249 && this.temps.heater_bed > 97);

    this.stage = 'Purging'; this.message = '';
    yield this.path(purgeLine());
    this.stage = 'Printing';
    const total = layers(this.slicing);
    for (let n = 0; n < total; n++) {
      this.layerNumber = n + 1; this.progress = n / total;
      if (n === 1) this.wanted.fan = 0.35;
      if (n === 3) this.wanted.fan = 0.6;
      if (toolFor(n) !== this.tool) yield* this.swap(toolFor(n), n);
      yield this.path(layer(n, this.slicing, [this.pos[0], this.pos[1]]));
    }
    this.progress = 1; this.stage = 'Done'; this.state = 'complete';
    this.targets.extruder = this.targets.heater_bed = 0; this.wanted.fan = 0; this.wanted.bedfan1 = 0;
    yield this.path([{ to: [this.pos[0], this.pos[1], this.pos[2] + 10], speed: 15 }, { to: [175, 330, this.pos[2] + 10], speed: 300 }]);
    yield this.wait(20);
  }

  /** Parks at the side and swaps the plastic. */
  private *swap(to: number, n: number): Generator<Step> {
    const z = (n + 1) * this.slicing.layerHeight + 2;
    this.stage = 'Changing color';
    yield this.path([{ to: [this.pos[0], this.pos[1], z], speed: 15 }, { to: [300, 60, z], speed: 300 }]);
    this.tool = to;
    yield this.wait(1.2);
    this.stage = 'Printing';
  }

  private *homeZ(): Generator<Step> {
    yield this.path([{ to: [165, 165, this.pos[2]], speed: 300 }]);
    yield { do: 'touch', speed: 8 };
    yield this.path([{ to: [165, 165, this.pos[2] + 3], speed: 8 }]);
    yield { do: 'touch', speed: 3 };
    this.pos[2] = -TRIGGER; // found zero: this is where the nozzle just lifts Tap
    yield this.path([{ to: [165, 165, 10], speed: 15 }]);
  }

  private path(moves: Move[]): Step { return { do: 'path', moves: plan([...this.pos], moves) }; }
  private until(f: () => boolean): Step { return { do: 'wait', until: f }; }
  private wait(seconds: number): Step { const end = this.t + seconds; return { do: 'wait', until: () => this.t >= end }; }

  // One step of time.

  tick() {
    this.t += DT;
    if (!this.halted) this.move(DT);
    const free = this.free();
    this.tap = Math.max(0, -free);

    const T = this.temps;
    const heat = (now: number, target: number, power: number, loss: number) => {
      const drive = Math.min(1, Math.max(0, (target - now) * 0.25 + (loss * (target - 25)) / power));
      return (target ? drive * power : 0) - loss * (now - 25);
    };
    const flow = this.laying ? 1.2 : 0;
    T.extruder += DT * (heat(T.extruder, this.targets.extruder, 9, 0.012 + this.fans.fan * 0.004) - flow * 0.4);
    T.heater_bed += DT * heat(T.heater_bed, this.targets.heater_bed, 1.35, 0.0055);
    T.chamber += DT * ((T.heater_bed - T.chamber) * 0.0022 - (T.chamber - 24) * 0.0016);
    this.wanted.hotend_fan = T.extruder > 50 ? 1 : 0;
    for (const f of FANS) this.fans[f] += (this.wanted[f] - this.fans[f]) * DT * 2.2;
    if (++this.ledTick % 25 === 0) this.lights();
    if (this.ledTick % 125 === 0) this.draw();
  }

  private move(dt: number) {
    let left = dt;
    for (let guard = 0; guard < 1000 && left > 1e-9; guard++) {
      if (!this.now) {
        const n = this.job.next();
        if (n.done) { this.clearBed(); this.off = [1.9, -1.2, -2.6, 0.8]; this.job = this.print(); continue; }
        this.now = n.value; this.index = 0; this.spent = 0; this.cornerDone = 0;
      }
      const s = this.now;
      if (s.do === 'wait') { if (s.until()) { this.now = null; continue; } return; }
      if (s.do === 'touch') {
        this.pos[2] -= s.speed * left;
        if (-this.free() >= TRIGGER) { this.pos[2] += -this.free() - TRIGGER; this.now = null; }
        return;
      }
      if (s.do === 'corners') {
        const most = Math.max(...s.by.map(Math.abs)) || 1e-9;
        const add = Math.min(s.speed * left, most - this.cornerDone);
        this.cornerDone += add;
        s.by.forEach((b, i) => { this.off[i] += (b * add) / most; });
        if (this.cornerDone >= most - 1e-9) this.now = null;
        return;
      }
      const m = s.moves[this.index];
      if (!m) { this.now = null; continue; }
      if (this.spent === 0) {
        m.mark?.();
        this.laying = m.bead ? { from: m.from, w: m.bead.width, h: m.bead.height, kind: m.bead.kind } : null;
      }
      const whole = duration(m), before = travel(m, this.spent);
      const use = Math.min(left, whole - this.spent);
      this.spent += use; left -= use;
      const done = this.spent >= whole - 1e-9, d = done ? m.length : travel(m, this.spent);
      if (done) this.pos = [...m.to]; else this.pos = [m.from[0] + m.dir[0] * d, m.from[1] + m.dir[1] * d, m.from[2] + m.dir[2] * d];
      this.e += ((m.e ?? 0) * (d - before)) / m.length;
      if (done) {
        if (m.bead) this.beads.push({ x0: m.from[0], y0: m.from[1], z0: m.from[2], x1: m.to[0], y1: m.to[1], z1: m.to[2], w: m.bead.width, h: m.bead.height, temp: this.temps.extruder, tool: this.tool, kind: m.bead.kind });
        this.index++; this.spent = 0; this.laying = null;
        const next = s.moves[this.index];
        if (next?.bead) this.laying = { from: next.from, w: next.bead.width, h: next.bead.height, kind: next.bead.kind };
      }
    }
  }

  /** Nozzle height if the bed weren't there. */
  private free(): number {
    const [lo, , hi] = CORNERS, u = (this.pos[0] - lo[0]) / (hi[0] - lo[0]), v = (this.pos[1] - lo[1]) / (hi[1] - lo[1]), o = this.off;
    const l = o[0] + (o[1] - o[0]) * v, r = o[3] + (o[2] - o[3]) * v;
    return this.pos[2] + l + (r - l) * u;
  }

  get xyz(): [number, number, number] { return [this.pos[0], this.pos[1], this.free() + this.tap]; }
  get gantry(): [number, number, number, number] { return this.off.map((o) => this.pos[2] + o) as [number, number, number, number]; }
  motor(i: number): number {
    const [x, y, z] = this.pos;
    if (i === 0) return ((x + y - this.zero[0]) / 40) * TAU;
    if (i === 1) return ((x - y - this.zero[1]) / 40) * TAU;
    if (i < 6) return ((z + this.off[i - 2] - this.zero[i]) / 8) * TAU;
    return (this.e / 47.088) * 9 * TAU;
  }

  private lights() {
    const c = (r: number, g: number, b: number, k = 1): [number, number, number, number] => [Math.round(r * k), Math.round(g * k), Math.round(b * k), 0];
    const hot = Math.min(1, Math.max(0, (this.temps.extruder - 40) / 200));
    const wave = 0.55 + 0.45 * Math.sin(this.t * 2.4);
    // As on red: one light behind the logo, then two at the nozzle.
    const logo = this.state === 'error' ? c(255, 0, 0, 0.5 + 0.5 * Math.sin(this.t * 6))
      : this.stage === 'Heating' ? c(255, 90 - 60 * hot, 0, wave)
        : this.stage === 'Leveling' ? c(150, 30, 255, wave)
          : this.stage === 'Homing' ? c(0, 170, 150, wave)
            : this.stage === 'Done' ? c(40, 255, 60, 0.7) : c(230, 30, 40, 0.85);
    const lamp = this.stage === 'Printing' || this.stage === 'Purging' || this.stage === 'Leveling' ? c(255, 244, 229) : c(255, 244, 229, 0.25);
    this.leds = {
      sb_leds: [logo, lamp, lamp],
      fysetc_mini12864: [this.state === 'error' ? c(255, 30, 20) : this.stage === 'Heating' ? c(255, 120, 60) : c(150, 190, 255), c(120, 120, 120), c(120, 120, 120)],
      caselight: [[0, 0, 0, 255]],
    };
  }

  private draw() {
    const s = new Screen(), n = (v: number) => String(Math.round(v)).padStart(3);
    const T = this.temps, G = this.targets;
    s.text(2, 1, 'SIM mock-voron');
    for (let x = 0; x < 128; x++) s.dot(x, 10);
    s.text(2, 14, `Nozzle ${n(T.extruder)}/${n(G.extruder)}\u00b0`);
    s.text(2, 24, `Bed    ${n(T.heater_bed)}/${n(G.heater_bed)}\u00b0`);
    s.text(2, 34, `Fan ${n(this.fans.fan * 100)}%  Z${this.xyz[2].toFixed(2)}`);
    s.text(2, 45, this.stage === 'Printing' ? `Layer ${this.layerNumber}/${layers(this.slicing)}` : this.message ? this.message.slice(0, 21) : this.stage);
    s.box(2, 55, 124, 7);
    s.box(4, 57, Math.round(120 * this.progress), 3, true);
    this.picture = s.hex();
  }
}
export { feed };
