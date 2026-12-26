// Flat outlines around things seen from above, and how to lay one over another.

export type P2 = [number, number];

/** The outline a rubber band would make around points (x, y, x, y, ...), counterclockwise. */
export function hull(points: ArrayLike<number>): P2[] {
  // First throw away what's well inside: everything within the corners of a 16-sided box.
  const n = points.length / 2;
  const DIRS = 16;
  const far = new Float64Array(DIRS).fill(-Infinity), who = new Int32Array(DIRS).fill(-1);
  const cx = Array.from({ length: DIRS }, (_, k) => Math.cos((k / DIRS) * Math.PI * 2));
  const cy = Array.from({ length: DIRS }, (_, k) => Math.sin((k / DIRS) * Math.PI * 2));
  for (let i = 0; i < n; i++) {
    const x = points[i * 2], y = points[i * 2 + 1];
    for (let k = 0; k < DIRS; k++) {
      const d = x * cx[k] + y * cy[k];
      if (d > far[k]) { far[k] = d; who[k] = i; }
    }
  }
  const core = around([...new Set(who)].filter((i) => i >= 0).map((i) => [points[i * 2], points[i * 2 + 1]]));
  const left: P2[] = [...core];
  if (core.length >= 3) {
    for (let i = 0; i < n; i++) {
      const x = points[i * 2], y = points[i * 2 + 1];
      let out = false;
      for (let k = 0; k < core.length && !out; k++) {
        const a = core[k], b = core[(k + 1) % core.length];
        out = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < -1e-9;
      }
      if (out) left.push([x, y]);
    }
  }
  return around(left);
}

/** Andrew's monotone chain. */
function around(p: P2[]): P2[] {
  p = [...p].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const half = (list: P2[]) => {
    const h: P2[] = [];
    for (const q of list) {
      while (h.length > 1) {
        const a = h[h.length - 2], b = h[h.length - 1];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 1e-12) break;
        h.pop();
      }
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half(p.reverse())];
}

export function center(h: P2[]): P2 {
  let a = 0, x = 0, y = 0;
  const o = h[0];
  for (let i = 1; i + 1 < h.length; i++) {
    const p = h[i], q = h[i + 1];
    const c = (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
    a += c;
    x += c * (o[0] + p[0] + q[0]);
    y += c * (o[1] + p[1] + q[1]);
  }
  if (Math.abs(a) < 1e-9) return [h.reduce((s, p) => s + p[0], 0) / h.length, h.reduce((s, p) => s + p[1], 0) / h.length];
  return [x / (3 * a), y / (3 * a)];
}

/** Within `gap` mm of a hull's inside. */
export function inside(h: P2[], x: number, y: number, gap: number): boolean {
  for (let i = 0; i < h.length; i++) {
    const a = h[i], b = h[(i + 1) % h.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    if (((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / l < -gap) return false;
  }
  return true;
}

export const area = (h: P2[]): number =>
  h.reduce((s, p, i) => s + p[0] * h[(i + 1) % h.length][1] - p[1] * h[(i + 1) % h.length][0], 0) / 2;

/** How far a hull reaches from its center, for each degree around. */
export const TURN = 360;
export function reach(h: P2[], c: P2): Float64Array {
  const out = new Float64Array(TURN);
  for (let k = 0; k < TURN; k++) {
    const a = (k / TURN) * Math.PI * 2, x = Math.cos(a), y = Math.sin(a);
    let best = -Infinity;
    for (const p of h) {
      const d = (p[0] - c[0]) * x + (p[1] - c[1]) * y;
      if (d > best) best = d;
    }
    out[k] = best;
  }
  return out;
}

export interface Turn { degrees: number; miss: number }

/** Ways to turn hull `b` so it covers hull `a`, best first, with the average miss in mm. `round` if
 * any way is as good as another. */
export function turns(a: Float64Array, b: Float64Array): { list: Turn[]; round: boolean; best: number } {
  const miss = new Float64Array(TURN);
  for (let k = 0; k < TURN; k++) {
    let s = 0;
    for (let i = 0; i < TURN; i++) s += Math.abs(a[i] - b[(i - k + TURN) % TURN]);
    miss[k] = s / TURN;
  }
  const best = Math.min(...miss), worst = Math.max(...miss);
  const list: Turn[] = [];
  for (let k = 0; k < TURN; k++) {
    const l = miss[(k + TURN - 1) % TURN], m = miss[k], r = miss[(k + 1) % TURN];
    if (m > l || m >= r || m > best + 0.4) continue;
    // Between whole degrees the miss is V-shaped: meet the two slopes.
    const slope = Math.max(l, r) - m;
    const part = slope > 1e-9 ? ((l - r) / slope) * 0.5 : 0;
    list.push({ degrees: k + part, miss: Math.max(m - Math.abs(part) * slope, 0) });
  }
  list.sort((p, q) => p.miss - q.miss);
  return { list, best, round: worst - best < Math.max(0.05, a[0] * 0.004) };
}
