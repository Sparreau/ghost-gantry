// The arithmetic behind edges.ts, without three.js so a worker can do it.

const FAR = 1000;
const SHARP = Math.cos((17 * Math.PI) / 180);

/** Packs a direction into 20 bits, so it survives as one 32-bit float. */
export function packNormal(x: number, y: number, z: number) {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / s, v = y / s;
  if (z < 0) { const a = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1); v = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1); u = a; }
  return Math.round((u * 0.5 + 0.5) * 1023) * 1024 + Math.round((v * 0.5 + 0.5) * 1023);
}

/** Numbers a whole part shares, each below 2^20. */
export interface PartData { a: number; b: number }

export interface EdgeJob { position: Float32Array; normal: Float32Array; index: Uint16Array | Uint32Array | null; data: PartData; edges: boolean }
export interface EdgeResult { position: Float32Array; normal: Float32Array; uv: Float32Array; uv1: Float32Array; color: Float32Array; index: Uint16Array | Uint32Array }

/**
 * Gives `uv` = (d0, d1), `uv1` = (d2, a) and `color` = (n0, n1, n2, b), where d are distances in mm to up
 * to three edges and n the packed directions beyond them. Triangles near an edge get their own corners;
 * the rest stay shared. Without `edges`, for shapes seen from far off, only the part's numbers are added.
 */
export function traceEdges(job: EdgeJob): EdgeResult {
  if (!job.edges) return plainData(job);
  const { position: pos, normal: nor, data } = job, vertices = pos.length / 3;
  const index = job.index ?? Uint32Array.from({ length: vertices }, (_, i) => i);
  const triangles = index.length / 3;

  // Corners at the same place are one corner, whatever their normals.
  const id = new Int32Array(vertices);
  let corners = 0;
  {
    let size = 1024; while (size < vertices * 2) size *= 2;
    const table = new Int32Array(size).fill(-1), mask = size - 1, Q = 5e5; // 2 microns
    const at = (i: number, k: number) => Math.round(pos[i * 3 + k] * Q);
    for (let i = 0; i < vertices; i++) {
      const x = at(i, 0), y = at(i, 1), z = at(i, 2);
      let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
      for (;;) {
        const j = table[h];
        if (j < 0) { table[h] = i; id[i] = corners++; break; }
        if (at(j, 0) === x && at(j, 1) === y && at(j, 2) === z) { id[i] = id[j]; break; }
        h = (h + 1) & mask;
      }
    }
  }

  // Pair up the two sides of every edge.
  const halves = triangles * 3, twin = new Int32Array(halves).fill(-1);
  {
    let size = 1024; while (size < halves * 2) size *= 2;
    const table = new Int32Array(size).fill(-1), mask = size - 1;
    const next = (h: number) => (h % 3 === 2 ? h - 2 : h + 1);
    for (let h = 0; h < halves; h++) {
      const a = id[index[h]], b = id[index[next(h)]];
      if (a === b) continue;
      let k = (Math.imul(Math.min(a, b), 73856093) ^ Math.imul(Math.max(a, b), 19349663)) & mask;
      for (;;) {
        const o = table[k];
        if (o < 0) { table[k] = h; break; }
        const c = id[index[o]], d = id[index[next(o)]];
        if (((c === a && d === b) || (c === b && d === a)) && twin[o] < 0) { twin[o] = h; twin[h] = o; break; }
        k = (k + 1) & mask;
      }
    }
  }

  // Sharp edges, each seen from one of its sides: the direction into the face, a point, both normals.
  const edge = new Float32Array(halves * 3), other = new Float32Array(halves);
  const sharp = new Uint8Array(halves);
  const first = new Int32Array(corners).fill(-1), link = new Int32Array(halves * 2).fill(-1);
  const mid = (h: number, k: number) => {
    const i = index[h], j = index[h % 3 === 2 ? h - 2 : h + 1];
    return nor[i * 3 + k] + nor[j * 3 + k];
  };
  let any = false;
  for (let h = 0; h < halves; h++) {
    const o = twin[h]; if (o < 0) continue;
    let ax = mid(h, 0), ay = mid(h, 1), az = mid(h, 2), bx = mid(o, 0), by = mid(o, 1), bz = mid(o, 2);
    const al = Math.hypot(ax, ay, az) || 1, bl = Math.hypot(bx, by, bz) || 1;
    ax /= al; ay /= al; az /= al; bx /= bl; by /= bl; bz /= bl;
    const cos = ax * bx + ay * by + az * bz;
    if (cos > SHARP || cos < -0.995) continue;
    const h1 = h % 3 === 2 ? h - 2 : h + 1, h2 = h1 % 3 === 2 ? h1 - 2 : h1 + 1;
    const i = index[h] * 3, j = index[h1] * 3, c = index[h2] * 3;
    let ex = pos[j] - pos[i], ey = pos[j + 1] - pos[i + 1], ez = pos[j + 2] - pos[i + 2];
    const el = Math.hypot(ex, ey, ez); if (el < 1e-7) continue;
    ex /= el; ey /= el; ez /= el;
    const px = pos[c] - pos[i], py = pos[c + 1] - pos[i + 1], pz = pos[c + 2] - pos[i + 2], along = px * ex + py * ey + pz * ez;
    let mx = px - ex * along, my = py - ey * along, mz = pz - ez * along;
    const ml = Math.hypot(mx, my, mz); if (ml < 1e-7) continue;
    edge[h * 3] = mx / ml; edge[h * 3 + 1] = my / ml; edge[h * 3 + 2] = mz / ml;
    other[h] = packNormal(bx, by, bz);
    sharp[h] = 1; any = true;
    const a = id[index[h]], b = id[index[h1]];
    link[h * 2] = first[a]; first[a] = h * 2;
    link[h * 2 + 1] = first[b]; first[b] = h * 2 + 1;
  }

  // Choose up to three edges for each triangle.
  const chosen = new Int32Array(any ? triangles * 3 : 0).fill(-1);
  let split = 0;
  if (any) for (let t = 0; t < triangles; t++) {
    let n = 0;
    const has = (h: number) => { for (let s = 0; s < n; s++) if (chosen[t * 3 + s] === h) return true; return false; };
    for (let s = 0; s < 3; s++) if (sharp[t * 3 + s]) chosen[t * 3 + n++] = t * 3 + s;
    for (let pass = 0; pass < 2 && n < 3; pass++) for (let s = 0; s < 3 && n < 3; s++) {
      const v = index[t * 3 + s];
      const own = sharp[t * 3 + s] || sharp[t * 3 + ((s + 2) % 3)];
      if (pass === 0 ? own : !own) continue;
      let best = -1, score = 0.4;
      for (let l = first[id[v]]; l >= 0; l = link[l]) {
        const h = l >> 1;
        if (has(h) || Math.floor(h / 3) === t) continue;
        const e = index[l & 1 ? (h % 3 === 2 ? h - 2 : h + 1) : h] * 3;
        if (nor[e] * nor[v * 3] + nor[e + 1] * nor[v * 3 + 1] + nor[e + 2] * nor[v * 3 + 2] < 0.97) continue;
        // Skip edges whose line, made longer, would cut through or run beside this triangle.
        let worst = Infinity;
        for (let q = 0; q < 3; q++) if (q !== s) {
          const p = index[t * 3 + q] * 3, x = pos[p] - pos[v * 3], y = pos[p + 1] - pos[v * 3 + 1], z = pos[p + 2] - pos[v * 3 + 2];
          worst = Math.min(worst, (x * edge[h * 3] + y * edge[h * 3 + 1] + z * edge[h * 3 + 2]) / (Math.hypot(x, y, z) || 1));
        }
        if (worst > score) { score = worst; best = h; }
      }
      if (best >= 0) chosen[t * 3 + n++] = best;
    }
    if (n) split++;
  }

  const keep = new Int32Array(vertices).fill(-1);
  let shared = 0;
  for (let t = 0; t < triangles; t++) if (!any || chosen[t * 3] < 0) for (let s = 0; s < 3; s++) { const v = index[t * 3 + s]; if (keep[v] < 0) keep[v] = shared++; }
  const total = shared + split * 3;
  const P = new Float32Array(total * 3), N = new Float32Array(total * 3), U = new Float32Array(total * 2), V = new Float32Array(total * 2), C = new Float32Array(total * 4);
  const I = total > 65535 ? new Uint32Array(halves) : new Uint16Array(halves);
  const copy = (from: number, to: number) => {
    for (let k = 0; k < 3; k++) { P[to * 3 + k] = pos[from * 3 + k]; N[to * 3 + k] = nor[from * 3 + k]; }
    U[to * 2] = U[to * 2 + 1] = V[to * 2] = FAR; V[to * 2 + 1] = data.a; C[to * 4 + 3] = data.b;
  };
  for (let v = 0; v < vertices; v++) if (keep[v] >= 0) copy(v, keep[v]);
  let w = shared;
  for (let t = 0; t < triangles; t++) {
    if (!any || chosen[t * 3] < 0) { for (let s = 0; s < 3; s++) I[t * 3 + s] = keep[index[t * 3 + s]]; continue; }
    for (let s = 0; s < 3; s++) {
      const v = index[t * 3 + s];
      copy(v, w);
      for (let k = 0; k < 3; k++) {
        const h = chosen[t * 3 + k]; if (h < 0) break;
        const o = index[h] * 3;
        const d = ((pos[v * 3] - pos[o]) * edge[h * 3] + (pos[v * 3 + 1] - pos[o + 1]) * edge[h * 3 + 1] + (pos[v * 3 + 2] - pos[o + 2]) * edge[h * 3 + 2]) * 1000;
        if (k < 2) U[w * 2 + k] = d; else V[w * 2] = d;
        C[w * 4 + k] = other[h];
      }
      I[t * 3 + s] = w++;
    }
  }
  return { position: P, normal: N, uv: U, uv1: V, color: C, index: I };
}

function plainData({ position, normal, index, data }: EdgeJob): EdgeResult {
  const n = position.length / 3, uv = new Float32Array(n * 2).fill(FAR), uv1 = new Float32Array(n * 2), color = new Float32Array(n * 4);
  for (let v = 0; v < n; v++) { uv1[v * 2] = FAR; uv1[v * 2 + 1] = data.a; color[v * 4 + 3] = data.b; }
  return { position, normal, uv, uv1, color, index: index ?? Uint32Array.from({ length: n }, (_, i) => i) };
}
