// The model's surface, sorted into a tree of boxes so the nearest point on it is found quickly.
// Plain arrays and no three.js: this runs in the worker and in Node's tests.
import { overlapping } from './bodies.ts';

export type V3 = [number, number, number];

export interface Surface {
  /** Nine numbers a triangle: its corners, counterclockwise seen from outside. */
  tris: Float32Array;
  /** Which way each triangle faces, three numbers. */
  normals: Float32Array;
  /** Eight 4-byte values a node: box low, box high, then two integers. In a leaf: first triangle,
   * and how many. Elsewhere: the second child (the first follows its parent), and 0. */
  nodes: Float32Array;
  lo: V3;
  hi: V3;
  /** The same model again as groups of bodies, if some of its bodies overlap. */
  parts: Surface[] | null;
}

const LEAF = 4;
const BINS = 16;

/** Sorts triangles (nine numbers each) into a tree. Drops ones without an area, and turns the model
 * right side out if it was inside out. */
export function buildSurface(soup: Float32Array): Surface {
  return { ...tree(soup), parts: overlapping(soup)?.map((s) => ({ ...tree(s), parts: null })) ?? null };
}

function tree(soup: Float32Array): Omit<Surface, 'parts'> {
  const total = Math.floor(soup.length / 9);
  let n = 0;
  let volume = 0;
  const keep = new Uint32Array(total);
  const mid = new Float32Array(total * 3);
  for (let t = 0; t < total; t++) {
    const o = t * 9;
    const ax = soup[o], ay = soup[o + 1], az = soup[o + 2];
    const ux = soup[o + 3] - ax, uy = soup[o + 4] - ay, uz = soup[o + 5] - az;
    const vx = soup[o + 6] - ax, vy = soup[o + 7] - ay, vz = soup[o + 8] - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const area = Math.hypot(nx, ny, nz);
    if (!(area > 1e-10) || !Number.isFinite(area)) continue;
    volume += ax * nx + ay * ny + az * nz;
    for (let a = 0; a < 3; a++) {
      const p = soup[o + a], q = soup[o + 3 + a], r = soup[o + 6 + a];
      mid[t * 3 + a] = (Math.min(p, q, r) + Math.max(p, q, r)) * 0.5;
    }
    keep[n++] = t;
  }
  if (!n) throw new Error('This model has no surface.');
  const order = keep.subarray(0, n);

  // At most 2n - 1 nodes, and fewer because leaves hold several.
  let nodes = new Float32Array(Math.max(n, 1) * 2 * 8);
  let ints = new Uint32Array(nodes.buffer);
  let used = 0;
  const counts = new Uint32Array(BINS);
  const boxes = new Float64Array(BINS * 6);
  const right = new Float64Array(BINS);

  const area = (b: Float64Array | number[], o: number) => {
    const x = b[o + 3] - b[o], y = b[o + 4] - b[o + 1], z = b[o + 5] - b[o + 2];
    return x < 0 ? 0 : x * y + y * z + z * x;
  };
  const grow = (b: Float64Array | number[], o: number, t: number) => {
    const s = t * 9;
    for (let a = 0; a < 3; a++) {
      const p = soup[s + a], q = soup[s + 3 + a], r = soup[s + 6 + a];
      const low = p < q ? (p < r ? p : r) : q < r ? q : r;
      const high = p > q ? (p > r ? p : r) : q > r ? q : r;
      if (low < b[o + a]) b[o + a] = low;
      if (high > b[o + 3 + a]) b[o + 3 + a] = high;
    }
  };

  // Work to do: from, to, and the parent whose second child this is (or -1).
  const todo: number[] = [0, n, -1];
  while (todo.length) {
    const parent = todo.pop()!;
    const to = todo.pop()!;
    const from = todo.pop()!;
    const node = used++;
    if (parent >= 0) ints[parent * 8 + 6] = node;
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const c = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) {
      const t = order[i];
      grow(box, 0, t);
      for (let a = 0; a < 3; a++) {
        const m = mid[t * 3 + a];
        if (m < c[a]) c[a] = m;
        if (m > c[a + 3]) c[a + 3] = m;
      }
    }
    nodes.set(box, node * 8);
    const axis = c[3] - c[0] > c[4] - c[1]
      ? (c[3] - c[0] > c[5] - c[2] ? 0 : 2) : c[4] - c[1] > c[5] - c[2] ? 1 : 2;
    const wide = c[axis + 3] - c[axis];
    if (to - from <= LEAF || !(wide > 1e-9)) {
      // Triangles stacked on one spot can't be split by place; halve a long list anyway.
      if (to - from <= LEAF * 4) {
        ints[node * 8 + 6] = from;
        ints[node * 8 + 7] = to - from;
        continue;
      }
    }
    let cut = (from + to) >> 1;
    if (wide > 1e-9) {
      counts.fill(0);
      for (let k = 0; k < BINS * 6; k++) boxes[k] = k % 6 < 3 ? Infinity : -Infinity;
      const scale = (BINS * 0.99999) / wide;
      for (let i = from; i < to; i++) {
        const k = Math.floor((mid[order[i] * 3 + axis] - c[axis]) * scale);
        counts[k]++;
        grow(boxes, k * 6, order[i]);
      }
      const sum = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      const join = (k: number) => {
        for (let a = 0; a < 3; a++) {
          if (boxes[k * 6 + a] < sum[a]) sum[a] = boxes[k * 6 + a];
          if (boxes[k * 6 + 3 + a] > sum[a + 3]) sum[a + 3] = boxes[k * 6 + 3 + a];
        }
      };
      let many = 0;
      for (let k = BINS - 1; k > 0; k--) {
        join(k);
        many += counts[k];
        right[k] = many ? area(sum, 0) * many : 0;
      }
      sum.fill(Infinity, 0, 3).fill(-Infinity, 3, 6);
      many = 0;
      let best = Infinity;
      let at = 1;
      for (let k = 1; k < BINS; k++) {
        join(k - 1);
        many += counts[k - 1];
        const cost = area(sum, 0) * many + right[k];
        if (many && many < to - from && cost < best) {
          best = cost;
          at = k;
        }
      }
      let i = from;
      let j = to - 1;
      while (i <= j) {
        if (Math.floor((mid[order[i] * 3 + axis] - c[axis]) * scale) < at) i++;
        else {
          const t = order[i];
          order[i] = order[j];
          order[j--] = t;
        }
      }
      if (i > from && i < to) cut = i;
    }
    ints[node * 8 + 7] = 0;
    // Popped last in, first out: the first child comes right after its parent.
    todo.push(cut, to, node, from, cut, -1);
    if ((used + 2) * 8 > nodes.length) {
      const more = new Float32Array(nodes.length * 2);
      more.set(nodes);
      nodes = more;
      ints = new Uint32Array(nodes.buffer);
    }
  }

  const tris = new Float32Array(n * 9);
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const o = order[i] * 9;
    const out = i * 9;
    tris.set(soup.subarray(o, o + 3), out);
    // Inside out: swap two corners.
    tris.set(soup.subarray(o + 3, o + 6), out + (volume < 0 ? 6 : 3));
    tris.set(soup.subarray(o + 6, o + 9), out + (volume < 0 ? 3 : 6));
    const ux = tris[out + 3] - tris[out], uy = tris[out + 4] - tris[out + 1], uz = tris[out + 5] - tris[out + 2];
    const vx = tris[out + 6] - tris[out], vy = tris[out + 7] - tris[out + 1], vz = tris[out + 8] - tris[out + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    normals[i * 3] = nx / l;
    normals[i * 3 + 1] = ny / l;
    normals[i * 3 + 2] = nz / l;
  }
  return {
    tris, normals, nodes: nodes.slice(0, used * 8),
    lo: [nodes[0], nodes[1], nodes[2]], hi: [nodes[3], nodes[4], nodes[5]],
  };
}

/** Finds the nearest point of a surface. The answer is left in the fields, to make no garbage. */
export class Finder {
  /** The nearest point. */
  x = 0; y = 0; z = 0;
  /** Which way the surface faces there. */
  nx = 0; ny = 0; nz = 0;
  private readonly surface: Surface;
  private readonly ints: Uint32Array;
  private readonly parts: Finder[] | null;
  /** What `signed` would have said, after `beside`. */
  plain = 0;
  private readonly stack = new Uint32Array(128);
  private readonly far = new Float64Array(128);

  constructor(surface: Surface) {
    this.surface = surface;
    this.ints = new Uint32Array(surface.nodes.buffer, surface.nodes.byteOffset, surface.nodes.length);
    this.parts = surface.parts?.map((p) => new Finder(p)) ?? null;
  }

  /** Distance from a point to the surface: above 0 outside, below 0 inside. NaN if nothing is within
   * `reach`. A good guess for `reach` makes it several times faster. */
  signed(px: number, py: number, pz: number, reach = Infinity): number {
    if (!this.parts) return this.one(px, py, pz, reach, null);
    // Of bodies that overlap, the one the point is deepest in decides. That's exact outside, and
    // inside as long as the nearest surface isn't where two bodies meet. A body beyond `reach`
    // can't be the one: the point would be outside it, and farther than the answer.
    let best = NaN;
    for (const p of this.parts) {
      const d = p.one(px, py, pz, reach, null);
      if (!(d >= best) && !Number.isNaN(d)) {
        best = d;
        this.take(p);
      }
    }
    return best;
  }

  /** The same, from a point on a wall. In the first and last layers the model's level underside or
   * top is nearer than its side, but a wall belongs to the side. `up`: which way is up, in the
   * model's coordinates. Closer than `close`, any face will do. */
  beside(px: number, py: number, pz: number, reach: number, up: ArrayLike<number>, close: number): number {
    if (!this.parts) return this.side(px, py, pz, reach, up, close);
    let best = NaN, plain = NaN;
    for (const again of [false, true]) {
      for (const p of this.parts) {
        // A second look at the bodies that were too far away, if the side of another is even farther.
        if (again && !(Number.isNaN(p.plain) && best > reach)) continue;
        const d = p.side(px, py, pz, again ? best : reach, up, close);
        if (!(p.plain >= plain) && !Number.isNaN(p.plain)) plain = p.plain;
        if (!(d >= best) && !Number.isNaN(d)) {
          best = d;
          this.take(p);
        }
      }
    }
    this.plain = plain;
    return best;
  }

  private side(px: number, py: number, pz: number, reach: number, up: ArrayLike<number>, close: number): number {
    const d = (this.plain = this.one(px, py, pz, reach, null));
    if (!(Math.abs(d) >= close) || Math.abs(up[0] * this.nx + up[1] * this.ny + up[2] * this.nz) < 0.999) return d;
    const { x, y, z, nx, ny, nz } = this;
    const e = this.one(px, py, pz, Infinity, up);
    if (Number.isNaN(e)) {
      this.x = x; this.y = y; this.z = z;
      this.nx = nx; this.ny = ny; this.nz = nz;
      return d;
    }
    // Whether it's inside is something only the whole body knows.
    return Math.sign(d) * Math.abs(e);
  }

  private take(p: Finder): void {
    this.x = p.x; this.y = p.y; this.z = p.z;
    this.nx = p.nx; this.ny = p.ny; this.nz = p.nz;
  }

  /** With `up`, only looks at faces that aren't level. */
  private one(px: number, py: number, pz: number, reach: number, up: ArrayLike<number> | null): number {
    const { tris, normals, nodes } = this.surface;
    const { ints, stack, far } = this;
    let best = reach * reach;
    let facing = -1;       // how squarely the best triangle faces the point, 0 to 1
    let found = -1;
    let bx = 0, by = 0, bz = 0;
    let top = 0;
    let node = 0;
    let near = 0;
    for (;;) {
      if (near <= best * 1.0000002 + 1e-10) {
        const count = ints[node * 8 + 7];
        if (count === 0) {
          const a = node + 1;
          const b = ints[node * 8 + 6];
          const da = boxDistance(nodes, a * 8, px, py, pz);
          const db = boxDistance(nodes, b * 8, px, py, pz);
          if (da <= db) {
            stack[top] = b;
            far[top++] = db;
            node = a;
            near = da;
          } else {
            stack[top] = a;
            far[top++] = da;
            node = b;
            near = db;
          }
          continue;
        }
        const from = ints[node * 8 + 6];
        for (let t = from; t < from + count; t++) {
          if (up && Math.abs(normals[t * 3] * up[0] + normals[t * 3 + 1] * up[1] + normals[t * 3 + 2] * up[2]) > 0.999) continue;
          // The nearest point of a triangle (Ericson, Real-Time Collision Detection, 5.1.5).
          const o = t * 9;
          const ax = tris[o], ay = tris[o + 1], az = tris[o + 2];
          const abx = tris[o + 3] - ax, aby = tris[o + 4] - ay, abz = tris[o + 5] - az;
          const acx = tris[o + 6] - ax, acy = tris[o + 7] - ay, acz = tris[o + 8] - az;
          const apx = px - ax, apy = py - ay, apz = pz - az;
          const d1 = abx * apx + aby * apy + abz * apz;
          const d2 = acx * apx + acy * apy + acz * apz;
          let v = 0, w = 0;
          if (d1 > 0 || d2 > 0) {
            const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
            const d3 = abx * bpx + aby * bpy + abz * bpz;
            const d4 = acx * bpx + acy * bpy + acz * bpz;
            if (d3 >= 0 && d4 <= d3) v = 1;
            else {
              const vc = d1 * d4 - d3 * d2;
              if (vc <= 0 && d1 >= 0 && d3 <= 0) v = d1 / (d1 - d3);
              else {
                const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
                const d5 = abx * cpx + aby * cpy + abz * cpz;
                const d6 = acx * cpx + acy * cpy + acz * cpz;
                if (d6 >= 0 && d5 <= d6) w = 1;
                else {
                  const vb = d5 * d2 - d1 * d6;
                  if (vb <= 0 && d2 >= 0 && d6 <= 0) w = d2 / (d2 - d6);
                  else {
                    const va = d3 * d6 - d5 * d4;
                    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                      w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                      v = 1 - w;
                    } else {
                      const k = 1 / (va + vb + vc);
                      v = vb * k;
                      w = vc * k;
                    }
                  }
                }
              }
            }
          }
          const qx = ax + abx * v + acx * w, qy = ay + aby * v + acy * w, qz = az + abz * v + acz * w;
          const ex = px - qx, ey = py - qy, ez = pz - qz;
          const d = ex * ex + ey * ey + ez * ez;
          const same = best * 2e-7 + 1e-10;
          if (d > best + same) continue;
          // At an edge or a corner several triangles are equally near. The one facing the point most
          // squarely knows whether it's inside or outside.
          const o3 = t * 3;
          const face = Math.abs(ex * normals[o3] + ey * normals[o3 + 1] + ez * normals[o3 + 2]) / Math.sqrt(d || 1);
          if (d < best - same || face > facing) {
            if (d < best) best = d;
            facing = face;
            found = t;
            bx = qx; by = qy; bz = qz;
          }
        }
      }
      if (top === 0) break;
      node = stack[--top];
      near = far[top];
    }
    if (found < 0) return NaN;
    this.x = bx; this.y = by; this.z = bz;
    this.nx = normals[found * 3]; this.ny = normals[found * 3 + 1]; this.nz = normals[found * 3 + 2];
    const side = (px - bx) * this.nx + (py - by) * this.ny + (pz - bz) * this.nz;
    return side < 0 ? -Math.sqrt(best) : Math.sqrt(best);
  }
}

function boxDistance(n: Float32Array, o: number, x: number, y: number, z: number): number {
  const dx = x < n[o] ? n[o] - x : x > n[o + 3] ? x - n[o + 3] : 0;
  const dy = y < n[o + 1] ? n[o + 1] - y : y > n[o + 4] ? y - n[o + 4] : 0;
  const dz = z < n[o + 2] ? n[o + 2] - z : z > n[o + 5] ? z - n[o + 5] : 0;
  return dx * dx + dy * dy + dz * dz;
}
