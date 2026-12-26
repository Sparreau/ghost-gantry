// Models are often made of several closed bodies that overlap: boxes pushed into each other, or a
// 3MF object with parts. A slicer melts them into one. Their faces inside the plastic aren't part
// of the surface, so bodies that overlap are measured one by one (see `Finder`).

interface Body { tris: number[] | null; from: number; to: number; volume: number; box: number[] }

const bits = new Float32Array(1);
const word = new Uint32Array(bits.buffer);
const scramble = (h: number) => {
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
};
/** A number for a corner, from where it is. */
function corner(soup: Float32Array, o: number, seed: number): number {
  let h = seed;
  for (let a = 0; a < 3; a++) {
    bits[0] = soup[o + a] + 0;      // -0 is 0
    h = scramble(h + word[0] + 0x9e3779b9);
  }
  return h;
}

/** Adds up a triangle's edges so that edges that run both ways cancel. Zero means closed. */
class Seam {
  one = 0;
  two = 0;
  add(soup: Float32Array, t: number): void {
    const o = t * 9;
    const p = [corner(soup, o, 1), corner(soup, o + 3, 1), corner(soup, o + 6, 1)];
    for (let k = 0; k < 3; k++) {
      const a = p[k], b = p[(k + 1) % 3];
      if (a === b) continue;
      const there = scramble(Math.imul(a, 31) + b), back = scramble(Math.imul(b, 31) + a);
      this.one = (this.one + there - back) | 0;
      this.two = (this.two + scramble(there ^ 0x5bd1e995) - scramble(back ^ 0x5bd1e995)) | 0;
    }
  }
  get closed(): boolean {
    return this.one === 0 && this.two === 0;
  }
}

/** The model as groups of triangles, with no two bodies in a group that overlap. Null if one group
 * does, as for most models, or if it can't be told because a body has holes. */
export function overlapping(soup: Float32Array): Float32Array[] | null {
  const total = Math.floor(soup.length / 9);
  // Files hold one body after the other, so a body ends where everything so far is closed.
  let bodies: Body[] = [];
  let seam = new Seam();
  let from = 0;
  for (let t = 0; t < total; t++) {
    seam.add(soup, t);
    if (!seam.closed) continue;
    bodies.push({ tris: null, from, to: t + 1, volume: 0, box: [] });
    from = t + 1;
  }
  if (from < total) return null;
  // Or they are mixed. Then a body is what hangs together.
  if (bodies.length === 1) {
    const found = apart(soup, total);
    if (!found) return null;
    bodies = found;
  }
  if (bodies.length < 2 || bodies.length > 3000) return null;

  for (const b of bodies) {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    each(b, (t) => {
      const o = t * 9;
      for (let k = 0; k < 9; k++) {
        const v = soup[o + k], a = k % 3;
        if (v < box[a]) box[a] = v;
        if (v > box[a + 3]) box[a + 3] = v;
      }
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = soup.subarray(o, o + 9);
      b.volume += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    });
    b.box = box;
  }
  bodies = bodies.filter((b) => b.volume);
  const whole = Math.sign(bodies.reduce((v, b) => v + b.volume, 0)) || 1;

  // A body that is inside out is a hollow: it stays with the smallest body around it.
  const solid = bodies.filter((b) => b.volume * whole > 0).sort((a, b) => Math.abs(b.volume) - Math.abs(a.volume));
  const with_ = new Map<Body, Body[]>(solid.map((b) => [b, [b]]));
  for (const b of bodies) {
    if (b.volume * whole > 0) continue;
    const around = solid.findLast((s) => [0, 1, 2].every((a) => s.box[a] <= b.box[a] && s.box[a + 3] >= b.box[a + 3]));
    if (around) with_.get(around)!.push(b);
    else with_.set(b, [b]);
  }

  const groups: Body[][] = [];
  for (const [b, all] of with_) {
    const free = groups.find((g) => !g.some((o) => [0, 1, 2].every((a) => o.box[a] <= b.box[a + 3] + 1e-3 && o.box[a + 3] >= b.box[a] - 1e-3)));
    if (free) free.push(...all);
    else groups.push([...all]);
  }
  if (groups.length < 2) return null;
  return groups.map((g) => {
    const out = new Float32Array(9 * g.reduce((n, b) => n + (b.tris?.length ?? b.to - b.from), 0));
    let n = 0;
    for (const b of g) each(b, (t) => out.set(soup.subarray(t * 9, t * 9 + 9), 9 * n++));
    return out;
  });
}

function each(b: Body, f: (t: number) => void): void {
  if (b.tris) for (const t of b.tris) f(t);
  else for (let t = b.from; t < b.to; t++) f(t);
}

/** Triangles that share corners, sorted into bodies. Null if one of them isn't closed. */
function apart(soup: Float32Array, total: number): Body[] | null {
  const parent = new Uint32Array(total).map((_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  // First triangle at each corner, by two numbers for the corner.
  const size = 2 ** Math.ceil(Math.log2(total * 3 + 1) + 0.5);
  const first = new Uint32Array(size), check = new Uint32Array(size);
  for (let t = 0; t < total; t++) {
    for (let k = 0; k < 9; k += 3) {
      const other = corner(soup, t * 9 + k, 2);
      let at = corner(soup, t * 9 + k, 1) & (size - 1);
      while (first[at] && check[at] !== other) at = (at + 1) & (size - 1);
      if (first[at]) parent[root(t)] = root(first[at] - 1);
      else {
        first[at] = t + 1;
        check[at] = other;
      }
    }
  }
  const lists = new Map<number, number[]>();
  for (let t = 0; t < total; t++) {
    const r = root(t);
    const list = lists.get(r);
    if (list) list.push(t);
    else lists.set(r, [t]);
  }
  if (lists.size < 2 || lists.size > 3000) return null;
  const out: Body[] = [];
  for (const tris of lists.values()) {
    const seam = new Seam();
    for (const t of tris) seam.add(soup, t);
    if (!seam.closed) return null;
    out.push({ tris, from: 0, to: 0, volume: 0, box: [] });
  }
  return out;
}
