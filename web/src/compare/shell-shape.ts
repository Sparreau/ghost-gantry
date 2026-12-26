// The model as a clean shell: smooth where it's round, sharp where it has corners, plus the lines
// along those corners. Built in the worker.
import type { Surface } from './surface.ts';

export interface ShellShape {
  position: Float32Array<ArrayBuffer>;
  normal: Float32Array<ArrayBuffer>;
  /** Pairs of points. */
  edges: Float32Array<ArrayBuffer>;
}

const CREASE = Math.cos((30 * Math.PI) / 180);

export function shellShape(s: Surface): ShellShape {
  const position = Float32Array.from(s.tris);
  const corners = position.length / 3, n = corners / 3, N = s.normals;

  // Give corners at the same place the same number.
  let size = 1;
  while (size < corners * 2) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const id = new Uint32Array(corners);
  const grid = new Int32Array(corners * 3);
  for (let i = 0; i < grid.length; i++) grid[i] = Math.round(position[i] * 5000);
  let points = 0;
  for (let c = 0; c < corners; c++) {
    const x = grid[c * 3], y = grid[c * 3 + 1], z = grid[c * 3 + 2];
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    for (;;) {
      const o = table[h];
      if (o < 0) { table[h] = c; id[c] = points++; break; }
      if (grid[o * 3] === x && grid[o * 3 + 1] === y && grid[o * 3 + 2] === z) { id[c] = id[o]; break; }
      h = (h + 1) & (size - 1);
    }
  }

  // Which corners meet at each point.
  const start = new Uint32Array(points + 1);
  for (let c = 0; c < corners; c++) start[id[c] + 1]++;
  for (let i = 0; i < points; i++) start[i + 1] += start[i];
  const next = start.slice(), meet = new Uint32Array(corners);
  for (let c = 0; c < corners; c++) meet[next[id[c]]++] = c;

  const area = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const o = t * 9, p = position;
    const ux = p[o + 3] - p[o], uy = p[o + 4] - p[o + 1], uz = p[o + 5] - p[o + 2], vx = p[o + 6] - p[o], vy = p[o + 7] - p[o + 1], vz = p[o + 8] - p[o + 2];
    area[t] = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  const alike = (a: number, b: number) => N[a * 3] * N[b * 3] + N[a * 3 + 1] * N[b * 3 + 1] + N[a * 3 + 2] * N[b * 3 + 2] > CREASE;
  const normal = new Float32Array(corners * 3);
  for (let c = 0; c < corners; c++) {
    const t = Math.floor(c / 3), a = start[id[c]], b = start[id[c] + 1];
    let x = 0, y = 0, z = 0;
    if (b - a <= 64) {
      for (let i = a; i < b; i++) {
        const u = Math.floor(meet[i] / 3);
        if (!alike(t, u)) continue;
        x += N[u * 3] * area[u]; y += N[u * 3 + 1] * area[u]; z += N[u * 3 + 2] * area[u];
      }
    }
    const l = Math.hypot(x, y, z);
    normal[c * 3] = l ? x / l : N[t * 3];
    normal[c * 3 + 1] = l ? y / l : N[t * 3 + 1];
    normal[c * 3 + 2] = l ? z / l : N[t * 3 + 2];
  }

  // Edges where two triangles meet at a corner. Very fine models have too many to be of use.
  const edges: number[] = [];
  if (n < 1_500_000) {
    const open = new Map<number, number>();
    for (let c = 0; c < corners; c++) {
      const t = Math.floor(c / 3), d = c % 3 === 2 ? c - 2 : c + 1;
      const a = Math.min(id[c], id[d]), b = Math.max(id[c], id[d]);
      if (a === b) continue;
      const key = a * points + b, other = open.get(key);
      if (other === undefined) { open.set(key, t); continue; }
      open.delete(key);
      if (!alike(t, other)) for (const e of [c, d]) edges.push(position[e * 3], position[e * 3 + 1], position[e * 3 + 2]);
    }
  }
  return { position, normal, edges: Float32Array.from(edges) };
}
