// Measures how far a print's outer surface is from the model's.
//
// A slicer cuts the model at the middle of each layer and lays the outer wall just inside that cut.
// So at the middle of a bead's height, its outer edge (half its width from its center line) should
// lie exactly on the model. The distance from there to the model is the miss: above 0 is too much
// plastic, below 0 too little.
import { Finder, type Surface } from './surface.ts';
import { cellOf, OVERHANG, OUTER, TOP, type Walls } from './walls.ts';

/** From the model's own coordinates to the bed: turn, scale, move. */
export interface Pose {
  /** 3 x 3, row by row. */
  turn: number[];
  move: [number, number, number];
  scale: number;
}

export const NONE = -32768;

/** Where on a bead to measure, as shares of its length. Never right at an end: corners belong to
 * two sides of the model. Long beads get a sample every 5 mm. */
function samples(long: number): number {
  return long < 1.2 ? 1 : Math.min(2 + Math.floor((long - 1) / 5), 40);
}
function place(i: number, n: number, long: number): number {
  if (n === 1) return 0.5;
  const inset = Math.min(0.5 / long, 0.25);
  return inset + ((1 - 2 * inset) * i) / (n - 1);
}

export class Meter {
  readonly walls: Walls;
  readonly find: Finder;
  private pose!: Pose;
  /** How close counts as right, mm. */
  tolerance = 0.1;

  // Results, by bead in `walls`. NaN where nothing was measured.
  /** Miss near its start and near its end, mm. */
  first = new Float32Array(0);
  last = new Float32Array(0);
  mean = new Float32Array(0);
  /** The largest miss along it. */
  worst = new Float32Array(0);
  /** Length measured, and how much of that was within the tolerance, mm. */
  long = new Float32Array(0);
  right = new Float32Array(0);
  /** Which way is out, on the bed. */
  outX = new Float32Array(0);
  outY = new Float32Array(0);
  /** Beads measured so far. The line of plastic after that isn't finished yet. */
  done = 0;

  private px = 0;
  private py = 0;
  private pz = 0;
  private away = Infinity;
  private up: number[] = [0, 0, 1];

  constructor(surface: Surface, walls: Walls) {
    this.walls = walls;
    this.find = new Finder(surface);
  }

  /** Puts the model somewhere, and forgets every measurement. */
  set at(pose: Pose) {
    this.pose = pose;
    this.up = pose.turn.slice(6, 9);
    this.done = 0;
    this.away = Infinity;
  }
  get at(): Pose {
    return this.pose;
  }

  /** Distance from a point on the bed to the model, mm. The nearest point and the way it faces are
   * in `find`, in the model's own coordinates. */
  distance(x: number, y: number, z: number): number {
    return this.ask(x, y, z, false);
  }

  /** The same from a point on a wall, to the side of the model that the wall belongs to. */
  private beside(x: number, y: number, z: number): number {
    return this.ask(x, y, z, true);
  }

  private ask(x: number, y: number, z: number, wall: boolean): number {
    const { turn: r, move, scale } = this.pose, f = this.find;
    const a = (x - move[0]) / scale, b = (y - move[1]) / scale, c = (z - move[2]) / scale;
    const px = r[0] * a + r[3] * b + r[6] * c, py = r[1] * a + r[4] * b + r[7] * c, pz = r[2] * a + r[5] * b + r[8] * c;
    // The last answer plus the way since then is as far as the nearest point can be.
    const reach = this.away + Math.hypot(x - this.px, y - this.py, z - this.pz) / scale + 1e-3;
    const d = wall ? f.beside(px, py, pz, reach, this.up, 0.02 / scale) : f.signed(px, py, pz, reach);
    this.away = Math.abs(wall ? f.plain : d);
    this.px = x;
    this.py = y;
    this.pz = z;
    return d * scale;
  }

  /** Which way the model faces at the nearest point, on the bed. */
  facing(out: [number, number, number]): void {
    const r = this.pose.turn, f = this.find;
    out[0] = r[0] * f.nx + r[1] * f.ny + r[2] * f.nz;
    out[1] = r[3] * f.nx + r[4] * f.ny + r[5] * f.nz;
    out[2] = r[6] * f.nx + r[7] * f.ny + r[8] * f.nz;
  }

  /** Measures every bead that `belongs` says is part of this object and isn't measured yet. */
  run(belongs: (k: number) => boolean): void {
    const n = this.walls.count;
    if (this.first.length < n) {
      const more = (a: Float32Array) => {
        const b = new Float32Array(Math.max(n, a.length * 2));
        b.set(a);
        return b;
      };
      for (const key of ['first', 'last', 'mean', 'worst', 'long', 'right', 'outX', 'outY'] as const) this[key] = more(this[key]);
    }
    let a = this.done;
    while (a < n) {
      let b = a + 1;
      while (b < n && this.walls.follows(b)) b++;
      this.first.fill(NaN, a, b);
      this.last.fill(NaN, a, b);
      this.mean.fill(NaN, a, b);
      this.worst.fill(NaN, a, b);
      this.long.fill(0, a, b);
      this.right.fill(0, a, b);
      if (belongs(a)) {
        if (this.walls.kind[a] === TOP) for (let k = a; k < b; k++) this.top(k);
        else this.wall(a, b);
      }
      if (b === n) break;
      a = b;
    }
    this.done = a;
  }

  private top(k: number): void {
    const { at, roof } = this.walls;
    const o = k * 8;
    const long = Math.hypot(at[o + 3] - at[o], at[o + 4] - at[o + 1]);
    const n = samples(long), h = at[o + 7];
    let sum = 0, many = 0;
    for (let i = 0; i < n; i++) {
      const t = place(i, n, long);
      const x = at[o] + (at[o + 3] - at[o]) * t, y = at[o + 1] + (at[o + 4] - at[o + 1]) * t, z = at[o + 2] + (at[o + 5] - at[o + 2]) * t;
      const d = this.distance(x, y, z);
      // Slicers run top lines a little way under the walls above. There the model goes on, and
      // so does the plastic: nothing is missing.
      if (d < -0.02) {
        const c = cellOf(x, y);
        if (c >= 0 && roof[c] > z + h * 0.5) continue;
      }
      this.note(k, d, long / n);
      sum += d;
      many++;
    }
    if (many) this.mean[k] = sum / many;
    this.outX[k] = this.outY[k] = 0;
  }

  private note(k: number, d: number, long: number): void {
    if (Number.isNaN(this.first[k])) {
      this.first[k] = d;
      this.worst[k] = d;
    }
    this.last[k] = d;
    if (Math.abs(d) > Math.abs(this.worst[k])) this.worst[k] = d;
    this.long[k] += long;
    // A thousandth of a millimeter for rounding: records hold whole ones.
    if (Math.abs(d) <= this.tolerance + 0.001) this.right[k] += long;
  }

  /** One line of plastic, beads a to b: an outer wall, usually a closed loop. */
  private wall(a: number, b: number): void {
    const { at, kind, touches } = this.walls;
    let outer = false, inner = false, total = 0;
    for (let k = a; k < b; k++) {
      outer ||= kind[k] === OUTER;
      inner ||= touches[k] !== 0 && kind[k] === OVERHANG;
      total += Math.hypot(at[k * 8 + 3] - at[k * 8], at[k * 8 + 4] - at[k * 8 + 1]);
    }
    // A slicer calls inner walls "overhang" too, where they hang over. They aren't on the surface.
    if (!outer && inner) return;

    // Which side is out: ask the model at some places along the line. It's the same for all of it.
    let vote = 0, votes = 0, passed = 0, next = 0;
    const out: [number, number, number] = [0, 0, 0];
    for (let k = a; k < b; k++) {
      const o = k * 8, dx = at[o + 3] - at[o], dy = at[o + 4] - at[o + 1], long = Math.hypot(dx, dy);
      passed += long;
      if (passed < next) continue;
      next = passed + total / 16;
      const d = this.beside((at[o] + at[o + 3]) / 2, (at[o + 1] + at[o + 4]) / 2, (at[o + 2] + at[o + 5]) / 2 - at[o + 7] / 2);
      this.facing(out);
      const flat = Math.hypot(out[0], out[1]);
      if (flat < 0.2) continue;
      const side = (out[0] * -dy + out[1] * dx) / (long * flat);
      if (Math.abs(side) < 0.7) continue;
      const weight = Math.min(long, total / 16) / (0.3 + Math.abs(Math.abs(d) - at[o + 6] / 2));
      vote += Math.sign(side) * weight;
      votes += weight;
    }
    const sure = Math.abs(vote) > votes * 0.3;
    const side = vote < 0 ? -1 : 1;

    const closed = Math.hypot(at[a * 8] - at[(b - 1) * 8 + 3], at[a * 8 + 1] - at[(b - 1) * 8 + 4]) < 0.5 && b - a > 2;
    let sum = 0, weights = 0, widths = 0;
    for (let k = a; k < b; k++) {
      const o = k * 8, dx = at[o + 3] - at[o], dy = at[o + 4] - at[o + 1], long = Math.hypot(dx, dy);
      const n = samples(long), w = at[o + 6] / 2;
      const sx = (-dy / long) * w, sy = (dx / long) * w;
      let mean = 0, many = 0, ox = 0, oy = 0;
      for (let i = 0; i < n; i++) {
        const t = place(i, n, long);
        const x = at[o] + dx * t, y = at[o + 1] + dy * t, z = at[o + 2] + (at[o + 5] - at[o + 2]) * t - at[o + 7] / 2;
        let d = NaN, fx = 0, fy = 0;
        // Plastic one line thick has a surface on both sides: take the worse one.
        for (const s of sure ? [side] : [1, -1]) {
          const px = x + sx * s, py = y + sy * s;
          if (this.covered(k, px, py, a, b, closed)) continue;
          const e = this.beside(px, py, z);
          if (Number.isNaN(d) || Math.abs(e) > Math.abs(d)) {
            d = e;
            this.facing(out);
            fx = out[0];
            fy = out[1];
          }
        }
        if (Number.isNaN(d)) continue;
        this.note(k, d, long / n);
        mean += d;
        ox += fx;
        oy += fy;
        many++;
      }
      if (!many) continue;
      this.mean[k] = mean / many;
      this.outX[k] = ox / many;
      this.outY[k] = oy / many;
      sum += mean * (long / n);
      weights += many * (long / n);
      widths += w * 2 * many * (long / n);
    }
    // A loop that is overhang all around could be either: a line's width inside means inner.
    if (!outer && weights && sum / weights < (-0.6 * widths) / weights) {
      this.first.fill(NaN, a, b);
      this.last.fill(NaN, a, b);
      this.mean.fill(NaN, a, b);
      this.long.fill(0, a, b);
      this.right.fill(0, a, b);
      return;
    }
    // Beads in the crook of an inside corner have no outside of their own. Color them like the next.
    let near = NaN;
    for (let k = a; k < b; k++) {
      if (Number.isNaN(this.last[k])) this.first[k] = this.last[k] = near;
      else near = this.last[k];
    }
    near = NaN;
    for (let k = b - 1; k >= a; k--) {
      if (Number.isNaN(this.first[k])) this.first[k] = this.last[k] = near;
      else near = this.first[k];
    }
  }

  /** True if a point beside bead `k` is inside the plastic of a bead just before or after it, as at
   * an inside corner. */
  private covered(k: number, x: number, y: number, a: number, b: number, closed: boolean): boolean {
    const at = this.walls.at;
    for (const step of [-1, 1]) {
      let passed = 0;
      for (let j = k + step, i = 0; i < 64; j += step, i++) {
        if (j < a || j >= b) {
          if (!closed) break;
          j = j < a ? b - 1 : a;
        }
        if (j === k) break;
        const o = j * 8, dx = at[o + 3] - at[o], dy = at[o + 4] - at[o + 1], l2 = dx * dx + dy * dy;
        const t = Math.max(0, Math.min(1, ((x - at[o]) * dx + (y - at[o + 1]) * dy) / (l2 || 1)));
        const ex = x - at[o] - dx * t, ey = y - at[o + 1] - dy * t, w = at[o + 6] / 2 - 0.03;
        if (w > 0 && ex * ex + ey * ey < w * w) return true;
        passed += Math.sqrt(l2);
        if (passed > at[k * 8 + 6] * 1.5) break;
      }
    }
    return false;
  }

  /** A quick look at one wall bead: its miss, and which way is out. False if no upright side of the
   * model runs along it. `dx0`, `dy0`: as if the bead lay that much further over. */
  glance(k: number, out: { miss: number; x: number; y: number; nx: number; ny: number }, dx0 = 0, dy0 = 0, along?: number): boolean {
    const at = this.walls.at, o = k * 8;
    const dx = at[o + 3] - at[o], dy = at[o + 4] - at[o + 1], long = Math.hypot(dx, dy) || 1;
    // Without a place to look: somewhere along it, but not at an end. Always the middle wouldn't show a
    // small turn.
    const t = along ?? (long < 1 ? 0.5 : 0.2 + 0.6 * ((k * 0.618034) % 1));
    const x = at[o] + dx * t + dx0, y = at[o + 1] + dy * t + dy0, z = at[o + 2] + (at[o + 5] - at[o + 2]) * t - at[o + 7] / 2;
    const d = this.beside(x, y, z);
    const n: [number, number, number] = [0, 0, 0];
    this.facing(n);
    const side = (n[0] * -dy + n[1] * dx) / long, w = at[o + 6] / 2;
    out.miss = Math.abs(d) - w;
    out.x = x;
    out.y = y;
    if (Math.abs(side) < 0.5) return false;
    const s = Math.sign(side) * w;
    out.miss = this.beside(x - (dy / long) * s, y + (dx / long) * s, z);
    this.facing(n);
    out.nx = n[0];
    out.ny = n[1];
    return true;
  }
}
