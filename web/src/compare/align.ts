// Lines a model up with the print: which way up it was printed, how far it was turned, and where.
import { area, center, hull, inside, reach, turns, type P2 } from './hull.ts';
import { Meter, type Pose } from './meter.ts';
import type { Outline } from './outlines.ts';
import type { Surface, V3 } from './surface.ts';
import { cellOf, islands, SIDE, TOP, type Walls } from './walls.ts';

/** Places on wall beads to look at: which bead, and how far along it, 0 to 1. Spread evenly over the
 * length of the walls, not over the beads: the short fat ones at corners all sit at the same end of a
 * wall, and as beads they'd outvote the walls between them and turn the model. */
export interface Looks { bead: Uint32Array; t: Float32Array }

/** Counts up at an uneven pace, one a step on average, so it never keeps time with the layers. */
const uneven = (i: number) => i + ((i * 0.618034) % 1);

/** One object on the bed. */
export interface Spot {
  name: string;
  /** Whether the slicer said where it is, or it was found from the beads. */
  from: 'gcode' | 'beads';
  hull: P2[];
  /** Height of its top and bottom, mm. */
  top: number;
  base: number;
  islands: Set<number>;
  /** Places on its outer walls, spread evenly. */
  some: Looks;
  /** Length of its outer walls is what counts; this is how many beads they have. */
  beads: number;
}

export interface Bed {
  spots: Spot[];
  /** Island of each square of the plan. */
  of: Uint16Array;
}

export const EVERYTHING = 'Everything on the bed';

/** Finds the objects on the bed. */
export function survey(walls: Walls, outlines: Outline[]): Bed {
  const { of, count } = islands(walls.plan);
  const at = walls.at;
  // Wall beads, sorted by island.
  const many = new Uint32Array(count + 2);
  const home = new Uint16Array(walls.count);
  const top = new Float32Array(count + 1).fill(-Infinity), base = new Float32Array(count + 1).fill(Infinity);
  for (let k = 0; k < walls.count; k++) {
    const o = k * 8, c = cellOf((at[o] + at[o + 3]) / 2, (at[o + 1] + at[o + 4]) / 2);
    const i = c < 0 ? 0 : of[c];
    home[k] = i;
    if (at[o + 2] > top[i]) top[i] = at[o + 2];
    if (walls.kind[k] === TOP) continue;
    if (at[o + 2] - at[o + 7] < base[i]) base[i] = at[o + 2] - at[o + 7];
    many[i + 1]++;
  }
  for (let i = 0; i <= count; i++) many[i + 1] += many[i];
  const next = many.slice();
  const order = new Uint32Array(many[count + 1]);
  for (let k = 0; k < walls.count; k++) if (walls.kind[k] !== TOP) order[next[home[k]]++] = k;
  const beadsOf = (i: number) => order.subarray(many[i], many[i + 1]);

  /** Around the outside of the walls: each bead as a rectangle, half a width longer at both ends. */
  const around = (list: Uint32Array[]): P2[] => {
    const p = new Float32Array(list.reduce((n, l) => n + l.length, 0) * 8);
    let n = 0;
    for (const l of list) for (const k of l) {
      const o = k * 8, dx = at[o + 3] - at[o], dy = at[o + 4] - at[o + 1], w = at[o + 6] / 2 / (Math.hypot(dx, dy) || 1);
      for (const [e, s] of [[0, 1], [0, -1], [3, 1], [3, -1]]) {
        const g = e ? w : -w;
        p[n++] = at[o + e] + dx * g - dy * w * s;
        p[n++] = at[o + e + 1] + dy * g + dx * w * s;
      }
    }
    return hull(p);
  };
  const some = (list: Uint32Array[]): Looks => {
    const long = (k: number) => Math.hypot(at[k * 8 + 3] - at[k * 8], at[k * 8 + 4] - at[k * 8 + 1]) + 1e-6;
    let total = 0;
    for (const l of list) for (const k of l) total += long(k);
    const n = Math.min(Math.ceil(total / 0.5), 3000), out = { bead: new Uint32Array(n), t: new Float32Array(n) };
    let i = 0, passed = 0;
    for (const l of list) for (const k of l) {
      const mm = long(k), end = Math.min(0.5 / mm, 0.25);
      for (let s; i < n && (s = (uneven(i) * total) / n) < passed + mm; i++) {
        out.bead[i] = k;
        out.t[i] = Math.max(end, Math.min(1 - end, (s - passed) / mm));
      }
      passed += mm;
    }
    // Rounding may leave the last one or two over.
    return i === n ? out : { bead: out.bead.slice(0, i), t: out.t.slice(0, i) };
  };
  const spot = (name: string, from: Spot['from'], list: number[], h?: P2[]): Spot => {
    const beads = list.map(beadsOf);
    return {
      name, from, hull: h ?? around(beads), islands: new Set(list), some: some(beads), beads: beads.reduce((n, l) => n + l.length, 0),
      top: Math.max(...list.map((i) => top[i])), base: Math.min(...list.map((i) => base[i])),
    };
  };

  const all = Array.from({ length: count }, (_, i) => i + 1).filter((i) => beadsOf(i).length >= 3)
    .sort((a, b) => beadsOf(b).length - beadsOf(a).length);
  const known = outlines.filter((o) => (o.polygon?.length ?? 0) >= 3).map((o) => ({ name: o.name, hull: hull(o.polygon!.flat()), list: [] as number[] }));
  const loose: number[] = [];
  for (const i of all) {
    const beads = beadsOf(i), step = Math.max(1, Math.floor(beads.length / 200));
    // The smallest outline that holds it: a small part can stand in the crook of a large one.
    const homes = known.filter((o) => {
      let n = 0, hit = 0;
      for (let b = 0; b < beads.length; b += step) {
        const p = beads[b] * 8;
        n++;
        if (inside(o.hull, at[p], at[p + 1], 1.5)) hit++;
      }
      return hit > n * 0.6;
    }).sort((a, b) => area(a.hull) - area(b.hull));
    if (homes.length) homes[0].list.push(i);
    else loose.push(i);
  }
  const spots = known.filter((o) => o.list.length).map((o) => spot(o.name, 'gcode', o.list, o.hull));
  const alone = loose.slice(0, 40);
  if (spots.length + alone.length > 1) {
    const every = [...known.flatMap((o) => o.list), ...alone];
    spots.push(spot(EVERYTHING, alone.length ? 'beads' : 'gcode', every, alone.length ? undefined : hull(known.flatMap((o) => o.hull.flat()))));
  }
  alone.forEach((i, n) => spots.push(spot(alone.length > 1 ? `Object ${n + 1}` : 'The print', 'beads', [i])));
  return { spots, of };
}

// --- turning things -----------------------------------------------------------------------------

export const SAME = [1, 0, 0, 0, 1, 0, 0, 0, 1];
/** Turn `b` first, then `a`. */
export const both = (a: number[], b: number[]): number[] =>
  Array.from({ length: 9 }, (_, i) => { const r = Math.floor(i / 3) * 3, c = i % 3; return a[r] * b[c] + a[r + 1] * b[3 + c] + a[r + 2] * b[6 + c]; });
const transposed = (t: number[]): number[] => [t[0], t[3], t[6], t[1], t[4], t[7], t[2], t[5], t[8]];
export const spin = (degrees: number, axis: 'x' | 'y' | 'z' = 'z'): number[] => {
  const quarter = Math.round(degrees / 90);
  const exact = Math.abs(degrees - quarter * 90) < 1e-9;
  const c = exact ? [1, 0, -1, 0][((quarter % 4) + 4) % 4] : Math.cos((degrees * Math.PI) / 180);
  const s = exact ? [0, 1, 0, -1][((quarter % 4) + 4) % 4] : Math.sin((degrees * Math.PI) / 180);
  return axis === 'z' ? [c, -s, 0, s, c, 0, 0, 0, 1] : axis === 'x' ? [1, 0, 0, 0, c, -s, 0, s, c] : [c, 0, s, 0, 1, 0, -s, 0, c];
};

/** The shortest turn that points `n` straight down. */
function down(n: V3): number[] {
  if (n[2] < -0.99999) return SAME;
  if (n[2] > 0.99999) return spin(180, 'x');
  const l = Math.hypot(n[0], n[1]), x = -n[1] / l, y = n[0] / l;         // axis: n x down, flat on the bed
  const c = -n[2], s = -l, k = 1 - c;
  const r = [x * x * k + c, x * y * k, y * s, x * y * k, y * y * k + c, -x * s, -y * s, x * s, c];
  const at = r[6] * n[0] + r[7] * n[1] + r[8] * n[2];
  return at < 0 ? r : [r[0], r[1], -r[2], r[3], r[4], -r[5], -r[6], -r[7], r[8]];
}

/** Ways the model may have stood: as it is, on each side of its box, and on its large flat faces. */
function stands(s: Surface): number[][] {
  const faces = new Map<string, { n: V3; area: number }>();
  let total = 0;
  for (let t = 0; t < s.normals.length / 3; t++) {
    const o = t * 9, T = s.tris;
    const ux = T[o + 3] - T[o], uy = T[o + 4] - T[o + 1], uz = T[o + 5] - T[o + 2], vx = T[o + 6] - T[o], vy = T[o + 7] - T[o + 1], vz = T[o + 8] - T[o + 2];
    const a = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    const n: V3 = [s.normals[t * 3], s.normals[t * 3 + 1], s.normals[t * 3 + 2]];
    const key = n.map((x) => Math.round(x * 200)).join();
    const f = faces.get(key);
    if (f) f.area += a;
    else faces.set(key, { n, area: a });
    total += a;
  }
  const out: V3[] = [[0, 0, -1], [0, 0, 1], [0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0]];
  for (const f of [...faces.values()].sort((a, b) => b.area - a.area).slice(0, 14)) {
    if (f.area < total * 0.01) break;
    if (!out.some((o) => o[0] * f.n[0] + o[1] * f.n[1] + o[2] * f.n[2] > 0.9998)) out.push(f.n);
  }
  return out.map(down);
}

/** The model seen from above after a turn, up to a height: points x, y, and its lowest and highest. */
function shadow(s: Surface, r: number[], height: number, scale = 1): { hull: P2[]; low: number; high: number } {
  const T = s.tris, n = T.length / 3;
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = r[6] * T[i * 3] + r[7] * T[i * 3 + 1] + r[8] * T[i * 3 + 2];
    if (z < low) low = z;
    if (z > high) high = z;
  }
  const cut = low + height / scale;
  const all = high <= cut;
  // A large model is thinned out here; the exact fit comes later.
  const step = all ? Math.max(1, Math.floor(n / 3 / 60000)) : 1;
  const p: number[] = [];
  for (let t = 0; t < n / 3; t += step) {
    const X = [0, 0, 0], Y = [0, 0, 0], Z = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const o = t * 9 + k * 3, x = T[o], y = T[o + 1], z = T[o + 2];
      X[k] = r[0] * x + r[1] * y + r[2] * z;
      Y[k] = r[3] * x + r[4] * y + r[5] * z;
      Z[k] = r[6] * x + r[7] * y + r[8] * z;
    }
    for (let k = 0; k < 3; k++) {
      const j = (k + 1) % 3;
      if (Z[k] <= cut) p.push(X[k], Y[k]);
      if (Z[k] <= cut !== Z[j] <= cut) {
        const f = (cut - Z[k]) / (Z[j] - Z[k]);
        p.push(X[k] + (X[j] - X[k]) * f, Y[k] + (Y[j] - Y[k]) * f);
      }
    }
  }
  return { hull: hull(p), low, high };
}

// --- the best fit -------------------------------------------------------------------------------

export interface Fit {
  pose: Pose;
  spot: number;
  /** The slicer's word for the place, or found from the beads. */
  how: 'gcode' | 'beads';
  /** Average distance of the walls looked at, mm: how well it fits. */
  miss: number;
  /** The same if the model could move freely: how well it's the same shape. */
  shape: number;
  /** How far the print's walls are from where the slicer put them, mm. Only with `gcode`. */
  off: [number, number];
  /** Larger or smaller than the model, seen from above: 1.004 is 0.4% larger. */
  size: number;
}

/** The same place on the bed, turned about point `c` until it faces like `found`. */
function turnedLike(told: Pose, found: Pose, c: P2): Pose {
  const by = both(found.turn, transposed(told.turn));
  const x = told.move[0] - c[0], y = told.move[1] - c[1];
  return { turn: found.turn, scale: told.scale, move: [c[0] + by[0] * x + by[1] * y, c[1] + by[3] * x + by[4] * y, told.move[2]] };
}

const flat = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Finds the object on the bed that looks most like the model, and how the model stood. */
export function align(meter: Meter, surface: Surface, bed: Bed, name: string, only?: number): Fit {
  const spots = bed.spots.map((s, i) => ({ s, i })).filter(({ i }) => only === undefined || i === only);
  if (!spots.length) throw new Error('Nothing on the bed can be compared yet: no outer walls have been printed.');
  interface Try { turn: number[]; spot: number; miss: number; pose: Pose }
  const tries: Try[] = [];
  const hulls = spots.map(({ s }) => { const c = center(s.hull); return { c, reach: reach(s.hull, c) }; });
  const called = flat(name);

  stands(surface).forEach((r, standing) => {
    const shadows = new Map<number, ReturnType<typeof shadow>>();
    spots.forEach(({ s, i }, n) => {
      const base = s.base > 0.4 ? s.base : 0;
      const tall = s.top - base;
      // Outlines show the whole object; beads only what's printed so far.
      const height = s.from === 'gcode' ? Infinity : tall + 0.01;
      let shade = shadows.get(height) ?? shadows.get(Infinity);
      if (!shade) {
        shade = shadow(surface, r, height);
        shadows.set(shade.high - shade.low <= height ? Infinity : height, shade);
      }
      const h = shade.high - shade.low;
      let cost = standing ? 0.02 : 0;
      if (h < tall - 0.35) cost += tall - h;
      else if (h > tall + 0.35) cost += Math.min((h - tall) * 0.03, 1);
      if (called && !flat(s.name).startsWith(called)) cost += 0.01;
      const c = center(shade.hull);
      const { list, round, best } = turns(hulls[n].reach, reach(shade.hull, c));
      const ways = round ? [...list, ...Array.from({ length: 120 }, (_, k) => ({ degrees: k * 3, miss: best }))] : list;
      for (const w of ways) {
        // Exactly nothing if it's nearly nothing; the fine fit below finds the rest.
        const degrees = Math.abs(w.degrees - Math.round(w.degrees / 90) * 90) < 0.3 ? Math.round(w.degrees / 90) * 90 : w.degrees;
        const turn = both(spin(degrees), r);
        const [x, y] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
        const move: V3 = [hulls[n].c[0] - (c[0] * x - c[1] * y), hulls[n].c[1] - (c[0] * y + c[1] * x), base - shade.low];
        tries.push({ turn, spot: i, miss: w.miss + cost + (degrees % 360 ? 0.005 : 0), pose: { turn, move, scale: 1 } });
      }
    });
  });

  // Outlines can match while holes and notches don't: a gear has many ways to turn. So ask a few
  // walls about each way, then let the best ones settle and ask more walls.
  tries.sort((a, b) => a.miss - b.miss);
  const extra = (t: Try) => (t.miss - tries[0].miss) * 0.2;
  const middle = (i: number) => hulls[spots.findIndex((s) => s.i === i)].c;
  const some = new Map(spots.map(({ s, i }) => [i, [thin(s.some, 80), thin(s.some, 400)]]));
  const few = tries.filter((t) => t.miss < tries[0].miss + 0.5).slice(0, 2500)
    .map((t) => ({ t, miss: average(meter, t.pose, some.get(t.spot)![0]) + extra(t) }))
    .sort((a, b) => a.miss - b.miss).slice(0, 40);
  const settled = few.map(({ t }) => {
    const beads = some.get(t.spot)![0], pose = settle(meter, t.pose, beads, middle(t.spot)).free;
    return { t, pose, miss: average(meter, pose, beads) + extra(t) };
  }).sort((a, b) => a.miss - b.miss).slice(0, 8);
  let best = settled[0], least = Infinity;
  for (const s of settled) {
    const beads = some.get(s.t.spot)![1];
    s.pose = settle(meter, s.pose, beads, middle(s.t.spot)).free;
    const m = average(meter, s.pose, beads) + extra(s.t);
    if (m < least - 1e-3) { least = m; best = s; }
  }

  // Outlines say exactly where it stands, but only roughly how it's turned.
  const spot = bed.spots[best.t.spot], told = spot.from === 'gcode';
  const c = middle(best.t.spot);
  // As large as the file says, whatever size fitted best.
  const start = turnedLike(best.t.pose, best.pose, c);
  const found = settle(meter, start, spot.some, c, told ? 0.12 : 5);
  const shape = average(meter, found.free, spot.some);
  return {
    pose: found.pose, spot: best.t.spot, how: spot.from, off: found.off, size: found.size, shape,
    miss: found.free === found.pose ? shape : average(meter, found.pose, spot.some),
  };
}

function thin(looks: Looks, n: number): Looks {
  const many = looks.bead.length;
  if (many <= n) return looks;
  const pick = Array.from({ length: n }, (_, i) => Math.floor((uneven(i) * many) / n));
  return { bead: Uint32Array.from(pick, (i) => looks.bead[i]), t: Float32Array.from(pick, (i) => looks.t[i]) };
}

/** Average distance of wall beads from the model, none counted for more than 1 mm. */
function average(meter: Meter, pose: Pose, looks: Looks): number {
  meter.at = pose;
  const g = { miss: 0, x: 0, y: 0, nx: 0, ny: 0 };
  let sum = 0;
  for (let i = 0; i < looks.bead.length; i++) {
    const upright = meter.glance(looks.bead[i], g, 0, 0, looks.t[i]);
    sum += Math.min(Math.abs(g.miss) + (upright ? 0 : 0.1), 1);
  }
  return sum / Math.max(looks.bead.length, 1);
}

/** Nudges the model until most walls lie on it. Walls that stay off, such as a shifted layer's, have
 * less and less say. If its middle, `c`, would have to move more than `most` mm, it stays, and `off`
 * says how far. `free` is where it fits best if it may also grow a little, by `size`. Without that, a
 * print that's slightly too large all around would end up in a corner, right on two sides only. */
export function settle(meter: Meter, start: Pose, looks: Looks, c: P2, most = Infinity): { pose: Pose; free: Pose; off: P2; size: number } {
  let free = start;
  const g = { miss: 0, x: 0, y: 0, nx: 0, ny: 0 };
  for (const cut of [Infinity, 1, 0.5, 0.25, 0.12, 0.06, 0.05, 0.03, 0.03, 0.03]) {
    meter.at = free;
    // Least squares for: move x, move y, turn, and grow, all around the middle.
    const A = new Float64Array(16), b = new Float64Array(4);
    for (let n = 0; n < looks.bead.length; n++) {
      if (!meter.glance(looks.bead[n], g, 0, 0, looks.t[n])) continue;
      const x = g.x - c[0], y = g.y - c[1];
      const row = [g.nx, g.ny, g.ny * x - g.nx * y, g.nx * x + g.ny * y];
      const w = 1 / (1 + (g.miss / cut) ** 2);
      for (let i = 0; i < 4; i++) {
        b[i] += w * row[i] * g.miss;
        for (let j = 0; j < 4; j++) A[i * 4 + j] += w * row[i] * row[j];
      }
    }
    const [dx, dy, da, ds] = solve(A, b, 4);
    const s = 1 + Math.max(-0.05, Math.min(0.05, ds)), r = spin((da * 180) / Math.PI), [x, y, z] = free.move;
    free = {
      turn: both(r, free.turn), scale: free.scale * s,
      move: [c[0] + dx + (r[0] * (x - c[0]) + r[1] * (y - c[1])) * s, c[1] + dy + (r[3] * (x - c[0]) + r[4] * (y - c[1])) * s, z * s],
    };
  }
  // Back to its own size, around its own middle.
  const size = free.scale / start.scale, by = both(free.turn, transposed(start.turn));
  const x = start.move[0] - c[0], y = start.move[1] - c[1];
  const mid: P2 = [free.move[0] - (by[0] * x + by[1] * y) * size, free.move[1] - (by[3] * x + by[4] * y) * size];
  const off: P2 = [mid[0] - c[0], mid[1] - c[1]];
  const turned = Math.abs(Math.atan2(by[3], by[0]) * 180) / Math.PI;
  if (Math.hypot(...off) > most || (most < 1 && turned > 0.3)) return { pose: start, free, off, size };
  const pose: Pose = { turn: free.turn, scale: start.scale, move: [mid[0] + by[0] * x + by[1] * y, mid[1] + by[3] * x + by[4] * y, start.move[2]] };
  return { pose, free, off: [0, 0], size };
}

/** Solves A x = b, small and symmetric. Directions nothing speaks for stay 0. */
export function solve(A: Float64Array, b: Float64Array, n: number): number[] {
  const m = A.slice(), x = Array.from(b);
  let trace = 0;
  for (let i = 0; i < n; i++) trace += m[i * n + i];
  for (let i = 0; i < n; i++) m[i * n + i] += trace * 1e-9 + 1e-12;
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(m[r * n + i]) > Math.abs(m[p * n + i])) p = r;
    if (p !== i) {
      for (let c = 0; c < n; c++) [m[i * n + c], m[p * n + c]] = [m[p * n + c], m[i * n + c]];
      [x[i], x[p]] = [x[p], x[i]];
    }
    for (let r = i + 1; r < n; r++) {
      const f = m[r * n + i] / m[i * n + i];
      for (let c = i; c < n; c++) m[r * n + c] -= f * m[i * n + c];
      x[r] -= f * x[i];
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let c = i + 1; c < n; c++) x[i] -= m[i * n + c] * x[c];
    x[i] /= m[i * n + i];
  }
  return x;
}

export { SIDE };
