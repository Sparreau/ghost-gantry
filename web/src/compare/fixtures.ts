// Made-up models and prints of them, for the tests and the demo page. A model is a stack of outlines;
// the "slicer" here cuts it at the middle of each layer, as real ones do.
import type { V3 } from './surface.ts';

export type Ring = [number, number][];

/** One height of a model: outlines counterclockwise, holes clockwise. Each has as many points, in the
 * same order, as the outline it becomes at the next height. */
export interface Level { z: number; rings: Ring[] }

export interface Shape {
  levels: Level[];
}

export const circle = (x: number, y: number, r: number, n: number, hole = false): Ring =>
  Array.from({ length: n }, (_, i) => {
    const a = ((hole ? -i : i) / n) * Math.PI * 2;
    return [x + r * Math.cos(a), y + r * Math.sin(a)];
  });

export const box = (w: number, d: number, h: number): Shape => {
  const ring: Ring = [[0, 0], [w, 0], [w, d], [0, d]];
  return { levels: [{ z: 0, rings: [ring] }, { z: h, rings: [ring] }] };
};

const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Cuts a flat outline with holes into triangles, by clipping ears. Slow, but these are small. */
function fill(rings: Ring[]): [number, number][][] {
  const area = (r: Ring) => r.reduce((s, p, i) => s + p[0] * r[(i + 1) % r.length][1] - p[1] * r[(i + 1) % r.length][0], 0);
  const out: [number, number][][] = [];
  const holes = rings.filter((r) => area(r) < 0);
  for (const outer of rings.filter((r) => area(r) > 0)) {
    let loop = [...outer];
    // Joins each hole to the outline by a bridge to its nearest point that no edge crosses.
    for (const hole of [...holes].sort((a, b) => Math.max(...b.map((p) => p[0])) - Math.max(...a.map((p) => p[0])))) {
      const h = hole.reduce((k, p, i) => (p[0] > hole[k][0] ? i : k), 0);
      const p = hole[h];
      const blocked = (q: [number, number]) => loop.some((a, i) => {
        const b = loop[(i + 1) % loop.length];
        if (a === q || b === q) return false;
        return cross(p, q, a) * cross(p, q, b) < -1e-12 && cross(a, b, p) * cross(a, b, q) < -1e-12;
      });
      const near = loop.map((q, i) => ({ i, d: Math.hypot(q[0] - p[0], q[1] - p[1]) })).sort((a, b) => a.d - b.d)
        .find(({ i }) => !blocked(loop[i]))!;
      const turned = [...hole.slice(h), ...hole.slice(0, h), p];
      loop = [...loop.slice(0, near.i + 1), ...turned, ...loop.slice(near.i)];
    }
    while (loop.length > 3) {
      const n = loop.length;
      let cut = -1;
      for (let i = 0; i < n && cut < 0; i++) {
        const a = loop[(i + n - 1) % n], b = loop[i], c = loop[(i + 1) % n];
        if (cross(a, b, c) <= 1e-12) continue;
        const inside = loop.some((p) => p !== a && p !== b && p !== c &&
          !(p[0] === a[0] && p[1] === a[1]) && !(p[0] === b[0] && p[1] === b[1]) && !(p[0] === c[0] && p[1] === c[1]) &&
          cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0);
        if (!inside) cut = i;
      }
      if (cut < 0) cut = 0;       // only slivers left
      const a = loop[(cut + n - 1) % n], b = loop[cut], c = loop[(cut + 1) % n];
      if (Math.abs(cross(a, b, c)) > 1e-12) out.push([a, b, c]);
      loop.splice(cut, 1);
    }
    if (Math.abs(cross(loop[0], loop[1], loop[2])) > 1e-12) out.push(loop);
  }
  return out;
}

/** The model as triangles, nine numbers each. Two levels at one height make a step. */
export function triangles(shape: Shape): Float32Array {
  const t: number[] = [];
  const flat = (l: Level, up: boolean) => {
    for (const [a, b, c] of fill(l.rings)) {
      for (const p of up ? [a, b, c] : [a, c, b]) t.push(p[0], p[1], l.z);
    }
  };
  const L = shape.levels;
  flat(L[0], false);
  for (let i = 0; i + 1 < L.length; i++) {
    const lo = L[i], hi = L[i + 1];
    if (lo.z === hi.z) continue;
    lo.rings.forEach((r, k) => {
      const s = hi.rings[k];
      r.forEach((p, j) => {
        const q = r[(j + 1) % r.length], P = s[j], Q = s[(j + 1) % s.length];
        t.push(p[0], p[1], lo.z, q[0], q[1], lo.z, Q[0], Q[1], hi.z);
        t.push(p[0], p[1], lo.z, Q[0], Q[1], hi.z, P[0], P[1], hi.z);
      });
    });
  }
  flat(L[L.length - 1], true);
  return Float32Array.from(t);
}

/** A binary STL file of triangles. */
export function stl(soup: Float32Array): ArrayBuffer {
  const n = soup.length / 9;
  const v = new DataView(new ArrayBuffer(84 + n * 50));
  v.setUint32(80, n, true);
  for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) v.setFloat32(84 + i * 50 + 12 + k * 4, soup[i * 9 + k], true);
  return v.buffer;
}

export interface PrintOptions {
  layer?: number;
  width?: number;
  /** Longest bead, mm. Real ones are short on curves and long on straights. */
  longest?: number;
  /** Where the model's own origin is on the bed, and how far it's turned, degrees. */
  at?: [number, number];
  turn?: number;
  /** Moves a layer, counted from 0. */
  shift?: (layer: number) => [number, number];
  /** Changes a bead's width by this much, mm. */
  fatten?: (layer: number, x: number, y: number) => number;
  walls?: number;
  infill?: boolean;
  /** Stop after this many layers. */
  layers?: number;
}

export interface Print {
  records: Float32Array;
  count: number;
  layers: { z: number; first: number }[];
}

/** Moves an outline inward (holes outward) by `d`. Fine while corners don't meet. */
function inset(r: Ring, d: number): Ring {
  const n = r.length;
  return r.map((p, i) => {
    const a = r[(i + n - 1) % n], b = r[(i + 1) % n];
    const u = [p[0] - a[0], p[1] - a[1]], v = [b[0] - p[0], b[1] - p[1]];
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    const m = [-u[1] / lu - v[1] / lv, u[0] / lu + v[0] / lv];
    const s = (2 * d) / (m[0] * m[0] + m[1] * m[1]);
    return [p[0] + m[0] * s, p[1] + m[1] * s];
  });
}

const cutAt = (shape: Shape, z: number): Ring[] => {
  const L = shape.levels;
  for (let i = 0; i + 1 < L.length; i++) {
    if (z < L[i].z || z >= L[i + 1].z) continue;
    const f = (z - L[i].z) / (L[i + 1].z - L[i].z);
    return L[i].rings.map((r, k) => r.map((p, j) => {
      const q = L[i + 1].rings[k][j];
      return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
    }));
  }
  return [];
};

/** Lines 0 or 90 degrees across an outline, back and forth, `gap` apart. */
function lines(rings: Ring[], gap: number, flip: boolean): [number, number, number, number][] {
  const R = rings.map((r) => r.map(([x, y]) => (flip ? [y, x] : [x, y])));
  const ys = R.flat().map((p) => p[1]);
  const out: [number, number, number, number][] = [];
  let back = false;
  for (let y = Math.min(...ys) + gap / 2; y < Math.max(...ys); y += gap) {
    const xs: number[] = [];
    for (const r of R) r.forEach((p, i) => {
      const q = r[(i + 1) % r.length];
      if (p[1] <= y !== q[1] <= y) xs.push(p[0] + ((q[0] - p[0]) * (y - p[1])) / (q[1] - p[1]));
    });
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const [a, b] = back ? [xs[i + 1], xs[i]] : [xs[i], xs[i + 1]];
      out.push(flip ? [y, a, y, b] : [a, y, b, y]);
    }
    back = !back;
  }
  return out;
}

/** Prints a model: the beads a good printer would lay. */
export function print(shape: Shape, o: PrintOptions = {}): Print {
  const { layer = 0.2, width = 0.45, longest = Infinity, at = [0, 0], turn = 0, walls = 2, infill = true } = o;
  const top = shape.levels[shape.levels.length - 1].z;
  const many = Math.min(Math.round(top / layer), o.layers ?? Infinity);
  let f = new Float32Array(1 << 16);
  let u = new Uint32Array(f.buffer);
  let n = 0;
  const layers: { z: number; first: number }[] = [];
  const c = Math.cos((turn * Math.PI) / 180), s = Math.sin((turn * Math.PI) / 180);
  for (let k = 0; k < many; k++) {
    const z = (k + 1) * layer;
    layers.push({ z, first: n });
    const [sx, sy] = o.shift?.(k) ?? [0, 0];
    const bead = (x0: number, y0: number, x1: number, y1: number, kind: number) => {
      const parts = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / longest));
      for (let i = 0; i < parts; i++) {
        if ((n + 1) * 8 > f.length) {
          const more = new Float32Array(f.length * 2);
          more.set(f);
          f = more;
          u = new Uint32Array(f.buffer);
        }
        const put = (t: number, e: number) => {
          const x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t;
          f[n * 8 + e] = x * c - y * s + at[0] + sx;
          f[n * 8 + e + 1] = x * s + y * c + at[1] + sy;
          f[n * 8 + e + 2] = z;
        };
        put(i / parts, 0);
        put((i + 1) / parts, 3);
        const w = width + (o.fatten?.(k, (x0 + x1) / 2, (y0 + y1) / 2) ?? 0);
        u[n * 8 + 6] = Math.round(w * 1000) | (Math.round(layer * 1000) << 16);
        u[n * 8 + 7] = 2400 | (kind << 24);
        n++;
      }
    };
    const rings = cutAt(shape, z - layer / 2);
    const above = cutAt(shape, z + layer / 2);
    for (let w = walls - 1; w >= 0; w--) {
      for (const r of rings) {
        const line = inset(r, width * (w + 0.5));
        line.forEach((p, i) => { const q = line[(i + 1) % line.length]; bead(p[0], p[1], q[0], q[1], w ? 2 : 1); });
      }
    }
    if (!infill) continue;
    const room = rings.map((r) => inset(r, width * (walls + 0.4)));
    const roof = k === many - 1 && !above.length;
    const solid = roof || k < 3 || k > many - 5;
    for (const [x0, y0, x1, y1] of lines(room, solid ? width : width * 6, k % 2 === 1)) bead(x0, y0, x1, y1, roof ? 10 : solid ? 3 : 4);
  }
  return { records: f.slice(0, n * 8), count: n, layers };
}

export const bounds = (soup: Float32Array): { lo: V3; hi: V3 } => {
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < soup.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3], soup[i]);
    hi[i % 3] = Math.max(hi[i % 3], soup[i]);
  }
  return { lo, hi };
};
