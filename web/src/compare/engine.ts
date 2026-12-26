// The whole comparison without a page: beads and a model in, misses and a report out. Runs in the
// worker, and in Node for the tests.
import { align, both, EVERYTHING, solve, spin, survey, type Bed, type Fit } from './align.ts';
import { Meter, NONE, type Pose } from './meter.ts';
import type { Solid } from './model-file.ts';
import type { Outline } from './outlines.ts';
import { buildSurface, type Surface, type V3 } from './surface.ts';
import { cellOf, OVERHANG, OUTER, TOP, Walls } from './walls.ts';

export interface Shift {
  /** Layers from and to, counted from 1. */
  from: number;
  to: number;
  /** Their heights, mm. */
  low: number;
  high: number;
  /** Which way, mm: right (X) and back (Y). */
  by: [number, number];
  /** How far, mm. */
  size: number;
}

export interface Report {
  /** Close enough counts as right, mm. */
  tolerance: number;
  /** Share of the outer wall within the tolerance, 0 to 1, by length. */
  wall: number;
  /** The same for top surfaces, or null if none are printed yet. */
  top: number | null;
  /** Outer wall measured, mm. */
  length: number;
  beads: number;
  /** The largest miss that holds on for half a millimeter, and where it is on the bed. */
  largest: { miss: number; at: V3; layer: number; bead: number } | null;
  shifts: Shift[];
  /** What the user should know, in plain words. */
  notes: string[];
}

export interface Placed {
  /** The object on the bed it's compared with, and all of them. */
  spot: number;
  spots: { name: string; from: 'gcode' | 'beads' }[];
  /** `gcode`: the slicer said where. `beads`: found from the print. `hand`: moved by the user. */
  how: 'gcode' | 'beads' | 'hand';
  pose: Pose;
  /** What the user changed. */
  nudge: Nudge;
}

/** One way to pair a model with an object on the bed. */
interface Found { model: number; solid: Solid; surface: Surface; meter: Meter; notes: string[]; fit: Fit }
/** Average miss, mm, above which it isn't the same shape. */
const POOR = 0.35;
const better = (a: Found | null, b: Found | null) => (a && !(b && b.fit.shape < a.fit.shape - 0.02) ? a : b);

interface Home { name: string | null; bead: number }

export interface Nudge { x: number; y: number; z: number; turn: number; scale: number }
export const STILL: Nudge = { x: 0, y: 0, z: 0, turn: 0, scale: 1 };

export class Engine {
  walls = new Walls();
  outlines: Outline[] = [];
  /** First bead of each layer, by number. */
  layers: number[] = [];
  tolerance = 0.1;
  /** What can be compared: each object in the file, and all of them together if there are several. */
  models: Solid[] = [];
  /** The one in use, by number. */
  model = 0;
  /** What was done to the model to make it fit, in plain words. */
  fitted: string[] = [];
  /** Set by the user: which model, which object on the bed. */
  private wanted: { model?: number; spot?: Home } = {};
  /** The object it's compared with. */
  private home: Home | null = null;
  /** Layers there were when it was last lined up. */
  private alignedAt = 0;
  private solid: Solid | null = null;
  surface: Surface | null = null;
  private meter: Meter | null = null;
  private bed: Bed | null = null;
  private fit: Fit | null = null;
  /** Quarter turns the user added. */
  private tipped: number[] | null = null;
  nudge: Nudge = { ...STILL };
  private mine = new Set<number>();
  private seenAt = 0;

  open(solids: Solid[]): void {
    this.models = solids.map(({ name, soup }) => ({ name, soup }));
    if (solids.length > 1) {
      const soup = new Float32Array(solids.reduce((n, s) => n + s.soup.length, 0));
      let at = 0;
      for (const s of solids) { soup.set(s.soup, at); at += s.soup.length; }
      this.models.unshift({ name: 'Everything in the file', soup });
    }
    this.solid = this.surface = this.meter = this.fit = null;
    this.wanted = {};
  }

  /** The bed was cleared. Keeps the model. */
  clear(): void {
    this.walls = new Walls();
    this.layers = [];
    this.bed = null;
    this.fit = null;
    this.outlines = [];
    this.wanted = { model: this.wanted.model };
  }

  /** Lines a model up with an object on the bed. Without numbers, finds the pair that fits best. */
  align(spot?: number, model?: number): Placed {
    if (!this.models.length) throw new Error('Open a model first.');
    this.bed = survey(this.walls, this.outlines);
    this.wanted = { model, spot: spot === undefined ? undefined : this.homeOf(spot) };
    const list = model === undefined ? this.models.slice(0, 12).map((_, i) => i) : [model];
    let found = this.bestOf(list, spot);
    if (!found) throw new Error('This model has no surface.');
    if (found.fit.shape > POOR && this.outlines.length && spot === undefined) {
      // The outlines may be from another print. What's on the bed counts.
      const { outlines, bed } = this;
      this.outlines = [];
      this.bed = survey(this.walls, []);
      const other = this.bestOf(list);
      if (other && other.fit.shape < found.fit.shape * 0.6) found = other;
      else Object.assign(this, { outlines, bed });
    }
    if (found.fit.shape > POOR) found = this.stretched(found, spot);
    ({ fit: this.fit, solid: this.solid, surface: this.surface, meter: this.meter, model: this.model, notes: this.fitted } = found);
    this.home = this.homeOf(found.fit.spot);
    this.alignedAt = this.walls.count;
    this.nudge = { ...STILL };
    this.tipped = null;
    this.place();
    return this.placed!;
  }

  private attempt(model: number, solid: Solid, spot?: number, notes: string[] = []): Found | null {
    let surface: Surface;
    try {
      surface = this.surface && this.solid?.soup === solid.soup ? this.surface : buildSurface(solid.soup);
    } catch {
      return null;
    }
    const meter = new Meter(surface, this.walls);
    return { model, solid, surface, meter, notes, fit: align(meter, surface, this.bed!, solid.name, spot) };
  }

  /** Earlier ones win ties: all of the file, then its first object. */
  private bestOf(models: number[], spot?: number): Found | null {
    let best: Found | null = null;
    for (const n of models) {
      best = better(best, this.attempt(n, this.models[n], spot));
      if (best && best.fit.shape < 0.05) break;
    }
    return best;
  }

  /** Files don't say their unit, and some slicers can mirror. Only tried if nothing fits as it is. */
  private stretched(found: Found, spot?: number): Found {
    const { model, solid: { name, soup }, surface: { lo, hi } } = found;
    const long = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
    for (const [by, what] of [[25.4, 'in inches'], [10, 'in centimeters'], [1000, 'in meters'], [1 / 25.4, '25.4 times too large']] as const) {
      if (long * by < 3 || long * by > 500) continue;
      found = better(found, this.attempt(model, { name, soup: soup.map((x) => x * by) }, spot, [`This file is ${what}. It was scaled to millimeters.`]))!;
      if (found.fit.shape < 0.2) return found;
    }
    const mirrored = { name, soup: soup.map((x, i) => (i % 3 ? x : -x)) };
    return better(found, this.attempt(model, mirrored, spot, ['The print is a mirror image of this model.']))!;
  }

  /** True if the print has grown so much since the model was lined up that it's worth doing again. */
  get stale(): boolean {
    return !!this.fit && this.placed!.how !== 'hand' && this.walls.count > this.alignedAt * 1.5;
  }
  alignAgain(): Placed {
    const { spot, model } = this.wanted;
    this.bed = survey(this.walls, this.outlines);
    return this.align(spot && this.find(spot), model);
  }

  // Objects are numbered afresh as the print grows, so remember one by its name or a bead in it.
  private homeOf(spot: number): Home {
    const s = this.bed!.spots[spot];
    return { name: s.from === 'gcode' || s.name === EVERYTHING ? s.name : null, bead: s.some.bead[0] };
  }
  private find({ name, bead }: Home): number {
    const { spots, of } = this.bed!, at = this.walls.at, o = bead * 8;
    if (name !== null) {
      const i = spots.findIndex((s) => s.name === name);
      if (i >= 0) return i;
    }
    const cell = cellOf((at[o] + at[o + 3]) / 2, (at[o + 1] + at[o + 4]) / 2);
    return Math.max(spots.findIndex((s) => s.name !== EVERYTHING && s.islands.has(of[cell])), 0);
  }

  /** Moves the model by hand: millimeters, degrees, and a scale (1 is as the file says). */
  move(n: Nudge): Placed {
    if (!this.fit) throw new Error('Open a model first.');
    this.nudge = n;
    this.place();
    return this.placed!;
  }

  /** Tips the model over a quarter turn, and stands it back on the bed. */
  tip(axis: 'x' | 'y' | 'z'): Placed {
    if (!this.fit) throw new Error('Open a model first.');
    this.tipped = both(spin(90, axis), this.tipped ?? [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    this.place();
    return this.placed!;
  }

  get placed(): Placed | null {
    if (!this.fit || !this.meter || !this.bed) return null;
    const n = this.nudge;
    const byHand = this.tipped !== null || n.x !== 0 || n.y !== 0 || n.z !== 0 || n.turn !== 0 || n.scale !== 1;
    return {
      spot: this.fit.spot, spots: this.bed.spots.map(({ name, from }) => ({ name, from })),
      how: byHand ? 'hand' : this.fit.how, pose: this.meter.at, nudge: { ...n },
    };
  }

  private place(): void {
    const { pose } = this.fit!, n = this.nudge, s = this.surface!;
    // Everything turns and grows around the middle of the model's foot.
    const corners = (p: Pose): { mid: V3; low: number } => {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < 8; i++) {
        const q = [i & 1 ? s.hi[0] : s.lo[0], i & 2 ? s.hi[1] : s.lo[1], i & 4 ? s.hi[2] : s.lo[2]];
        for (let r = 0; r < 3; r++) {
          const v = (p.turn[r * 3] * q[0] + p.turn[r * 3 + 1] * q[1] + p.turn[r * 3 + 2] * q[2]) * p.scale + p.move[r];
          lo[r] = Math.min(lo[r], v);
          hi[r] = Math.max(hi[r], v);
        }
      }
      return { mid: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]], low: lo[2] };
    };
    let turn = pose.turn;
    if (this.tipped) turn = both(this.tipped, turn);
    if (n.turn) turn = both(spin(n.turn), turn);
    let next: Pose = pose;
    if (turn !== pose.turn || n.scale !== 1) {
      const was = corners(pose);
      next = { turn, move: [0, 0, 0], scale: pose.scale * n.scale };
      const now = corners(next);
      next.move = [was.mid[0] - now.mid[0], was.mid[1] - now.mid[1], was.low - now.low];
    }
    this.meter!.at = { ...next, move: [next.move[0] + n.x, next.move[1] + n.y, next.move[2] + n.z] };
    this.members();
  }

  /** Which separate pieces on the bed are this model: its spot's, and any that lie on it. */
  private members(): void {
    this.bed = survey(this.walls, this.outlines);
    this.seenAt = this.walls.seen;
    this.fit!.spot = this.find(this.home!);
    this.mine = new Set(this.bed.spots[this.fit!.spot].islands);
  }

  /** Measures what's new, or everything after a move. Returns the misses to show, two for each bead
   * from `from` on: near its start and near its end, in thousandths of a millimeter. */
  measure(): { from: number; marks: Int16Array } {
    const m = this.meter!, w = this.walls;
    m.tolerance = this.tolerance;
    // A print that has grown may have joined pieces that were apart.
    if (this.seenAt !== w.seen) this.members();
    const of = this.bed!.of, at = w.at, first = m.done;
    m.run((k) => {
      const c = cellOf((at[k * 8] + at[k * 8 + 3]) / 2, (at[k * 8 + 1] + at[k * 8 + 4]) / 2);
      return c >= 0 && this.mine.has(of[c]);
    });
    const from = first === 0 ? 0 : first < w.count ? w.index[first] : w.seen;
    const marks = new Int16Array((w.seen - from) * 2).fill(NONE);
    for (let k = first; k < w.count; k++) {
      if (Number.isNaN(m.first[k])) continue;
      const o = (w.index[k] - from) * 2;
      marks[o] = short(m.first[k]);
      marks[o + 1] = short(m.last[k]);
    }
    return { from, marks };
  }

  /** The layer of every kept bead, from 0. */
  private layerOf(): Uint32Array {
    const { index, count } = this.walls, L = this.layers;
    const out = new Uint32Array(count);
    let l = 0;
    for (let k = 0; k < count; k++) {
      while (l + 1 < L.length && L[l + 1] <= index[k]) l++;
      out[k] = l;
    }
    return out;
  }

  report(): Report {
    const m = this.meter!, w = this.walls, { at, kind, count } = w;
    let long = 0, right = 0, topLong = 0, topRight = 0, beads = 0;
    let largest: Report['largest'] = null;
    const layer = this.layerOf();
    for (let k = 0; k < count; k++) {
      if (!m.long[k]) continue;
      beads++;
      if (kind[k] === TOP) { topLong += m.long[k]; topRight += m.right[k]; } else { long += m.long[k]; right += m.right[k]; }
      const at0 = Math.abs(m.worst[k]);
      if (at0 <= Math.abs(largest?.miss ?? 0)) continue;
      // Specks don't count: the miss must hold on for half a millimeter, over one bead or several.
      let held = at0, passed = length(at, k);
      for (let j = k + 1; passed < 0.5 && held > 0; j++) {
        if (j >= count || !w.follows(j)) held = 0;
        else if (m.long[j]) held = Math.sign(m.mean[j]) === Math.sign(m.worst[k]) ? Math.min(held, Math.abs(m.mean[j])) : 0;
        passed += held ? length(at, j) : 0;
      }
      if (held > Math.abs(largest?.miss ?? 0)) {
        const o = k * 8;
        largest = {
          miss: Math.sign(m.worst[k]) * held, layer: layer[k] + 1, bead: w.index[k],
          at: [(at[o] + at[o + 3]) / 2, (at[o + 1] + at[o + 4]) / 2, (at[o + 2] + at[o + 5]) / 2],
        };
      }
    }
    return {
      tolerance: this.tolerance, wall: long ? right / long : 0, top: topLong ? topRight / topLong : null,
      length: long, beads, largest, shifts: long ? this.shifts(layer) : [], notes: this.notes(long),
    };
  }

  private notes(long: number): string[] {
    const out: string[] = [];
    const kinds = this.walls.kinds, fit = this.fit;
    if (!long) {
      const known = kinds.reduce((n, c, i) => n + (i ? c : 0), 0);
      out.push(known ? 'No outer wall of this object has been printed yet.'
        : 'These beads do not say what they are, so walls cannot be told from filling. Print a file from a slicer that writes ;TYPE: comments.');
      return out;
    }
    if (!fit) return out;
    out.push(...this.fitted);
    const n = this.placed!;
    if (n.how !== 'hand' && fit.shape > POOR) out.push('This model does not match anything on the bed well. Is it the right file?');
    else if (Math.hypot(...fit.off) > 0) {
      out.push(`The whole object stands ${Math.hypot(...fit.off).toFixed(2)} mm from where the slicer put it.`);
    }
    if (n.how !== 'hand' && fit.shape < POOR && Math.abs(fit.size - 1) * this.reach() > 0.08) {
      const size = (Math.abs(fit.size - 1) * 100).toFixed(2);
      out.push(`The print is ${size}% ${fit.size > 1 ? 'larger' : 'smaller'} than the model, as if the slicer was told to make up for shrinking. Set the scale to ${(fit.size * 100).toFixed(2)}% to leave that out.`);
    }
    return out;
  }

  /** Half the model's width, mm. */
  private reach(): number {
    const { lo, hi } = this.surface!;
    return Math.max(hi[0] - lo[0], hi[1] - lo[1]) / 2;
  }

  /** How far to `apply` when the user accepts the note about size. */
  get size(): number {
    return this.fit?.size ?? 1;
  }

  /** Finds layers that lie to one side of where they should be. */
  private shifts(layer: Uint32Array): Shift[] {
    const m = this.meter!, w = this.walls, many = Math.max(this.layers.length, 1);
    const X = new Float64Array(many), Y = new Float64Array(many), S = new Float64Array(many * 5), wide = new Float64Array(many);
    const step = 0.1;
    for (let round = 0; round < 6; round++) {
      S.fill(0);
      wide.fill(0);
      for (let k = 0; k < w.count; k++) {
        if (!m.long[k] || (w.kind[k] !== OUTER && w.kind[k] !== OVERHANG)) continue;
        const l = layer[k], nx = m.outX[k], ny = m.outY[k];
        const left = m.mean[k] - X[l] * nx - Y[l] * ny;
        const g = round ? m.long[k] / (1 + (left / step) ** 2) : m.long[k];
        const o = l * 5;
        S[o] += g * nx * nx;
        S[o + 1] += g * nx * ny;
        S[o + 2] += g * ny * ny;
        S[o + 3] += g * nx * m.mean[k];
        S[o + 4] += g * ny * m.mean[k];
        wide[l] += g;
      }
      for (let l = 0; l < many; l++) {
        if (!wide[l]) continue;
        const o = l * 5;
        // A little pull toward zero: a layer with walls on one side only can't tell a shift from
        // a wide bead.
        const hold = wide[l] * 0.01;
        const [x, y] = solve(Float64Array.of(S[o] + hold, S[o + 1], S[o + 1], S[o + 2] + hold), Float64Array.of(S[o + 3], S[o + 4]), 2);
        X[l] = x * (1 + (2 * hold) / wide[l]);
        Y[l] = y * (1 + (2 * hold) / wide[l]);
      }
    }
    // That is right for small shifts. For a large one, slide the layer back by it, look again at
    // some of its walls, and correct, until it lies on the model.
    const g = { miss: 0, x: 0, y: 0, nx: 0, ny: 0 };
    for (let k = 0; k < w.count;) {
      const l = layer[k], from = k;
      while (k < w.count && layer[k] === l) k++;
      if (Math.hypot(X[l], Y[l]) < this.tolerance * 0.8) continue;
      const some: number[] = [];
      for (let j = from; j < k; j++) if (m.long[j] && w.kind[j] !== TOP) some.push(j);
      const skip = Math.max(1, some.length / 150);
      for (let round = 0; round < 8; round++) {
        let xx = 0, xy = 0, yy = 0, x = 0, y = 0, all = 0;
        for (let i = 0; i < some.length; i += skip) {
          const j = some[Math.floor(i)];
          if (!m.glance(j, g, -X[l], -Y[l])) continue;
          const v = m.long[j] / (1 + (g.miss / step) ** 2);
          xx += v * g.nx * g.nx; xy += v * g.nx * g.ny; yy += v * g.ny * g.ny;
          x += v * g.nx * g.miss; y += v * g.ny * g.miss;
          all += v;
        }
        const hold = all * 0.01 + 1e-9;
        const [dx, dy] = solve(Float64Array.of(xx + hold, xy, xy, yy + hold), Float64Array.of(x, y), 2);
        X[l] += dx;
        Y[l] += dy;
        if (Math.hypot(dx, dy) < 0.002) break;
      }
    }
    const out: Shift[] = [];
    const height = this.heights(layer, many);
    for (let l = 0; l < many; l++) {
      if (!wide[l]) continue;
      const size = Math.hypot(X[l], Y[l]);
      if (size <= this.tolerance) continue;
      const now = out[out.length - 1];
      if (now && now.to === l && Math.hypot(now.by[0] - X[l], now.by[1] - Y[l]) < 0.05 + now.size * 0.05) {
        const n = now.to - now.from + 1;
        now.by = [(now.by[0] * n + X[l]) / (n + 1), (now.by[1] * n + Y[l]) / (n + 1)];
        now.size = Math.hypot(...now.by);
        now.to = l + 1;
        now.high = height[l];
      } else {
        out.push({ from: l + 1, to: l + 1, low: height[l], high: height[l], by: [X[l], Y[l]], size });
      }
    }
    return out;
  }

  private heights(layer: Uint32Array, many: number): Float64Array {
    const z = new Float64Array(many);
    for (let k = 0; k < this.walls.count; k++) z[layer[k]] = Math.max(z[layer[k]], this.walls.at[k * 8 + 2]);
    return z;
  }
}

const length = (at: Float32Array, k: number) => Math.hypot(at[k * 8 + 3] - at[k * 8], at[k * 8 + 4] - at[k * 8 + 1]);
const short = (mm: number) => Math.max(-32767, Math.min(32767, Math.round(mm * 1000)));

/** The report in one line. */
export function inOneLine(r: Report): string {
  if (!r.length) return r.notes[0] ?? 'Nothing to compare yet.';
  const parts = [`${share(r.wall)} of the outer wall is within ${r.tolerance} mm`];
  if (r.largest) {
    const { miss, at, layer } = r.largest;
    parts.push(`largest miss ${Math.abs(miss).toFixed(2)} mm too ${miss > 0 ? 'much' : 'little'}, at X ${at[0].toFixed(1)} Y ${at[1].toFixed(1)} on layer ${layer}`);
  }
  if (!r.shifts.length) parts.push('no shifted layers');
  else {
    const [s] = [...r.shifts].sort((a, b) => b.size - a.size);
    const which = s.from === s.to ? `layer ${s.from}` : `layers ${s.from} to ${s.to}`;
    const others = r.shifts.length > 1 ? `, and ${r.shifts.length - 1} more` : '';
    parts.push(`${which} shifted ${s.size.toFixed(2)} mm ${toward(s.by)}${others}`);
  }
  return `${parts.join(' · ')}.`;
}

/** Never rounds up to a perfect score. */
const share = (x: number) => (x >= 1 ? '100%' : `${Math.min(Math.floor(x * 1000) / 10, 99.9).toFixed(1)}%`);

export function toward([x, y]: [number, number]): string {
  const a = Math.abs(x), b = Math.abs(y);
  const side = x > 0 ? 'right' : 'left', deep = y > 0 ? 'back' : 'front';
  if (b < a * 0.3) return `to the ${side}`;
  if (a < b * 0.3) return `to the ${deep}`;
  return `to the ${deep} ${side}`;
}
