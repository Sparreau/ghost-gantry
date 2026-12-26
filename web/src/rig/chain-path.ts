// Curves between two moving ends: folding cable chains and springy cables of fixed length, and a tube
// that slides.
import { add, cross, dot, length, scale, sub, unit } from './math.ts';
import type { V3 } from './structure.ts';

/** Points along a curve, evenly spaced in length, with headings. Reused every frame. */
export class Curve {
  readonly points: Float64Array;
  readonly headings: Float64Array;
  readonly count: number;
  constructor(count: number) {
    this.count = count;
    this.points = new Float64Array(count * 3);
    this.headings = new Float64Array(count * 3);
  }
  set(i: number, p: V3, h: V3) { this.points.set(p, i * 3); this.headings.set(h, i * 3); }
  measure(): number {
    let sum = 0;
    const P = this.points;
    for (let i = 3; i < P.length; i += 3) sum += Math.hypot(P[i] - P[i - 3], P[i + 1] - P[i - 2], P[i + 2] - P[i - 1]);
    return sum;
  }
}

/**
 * A chain that leaves both ends the same way and folds over in between: straight, half circle,
 * straight. The fold travels at half the speed of the moving end, and the length never changes.
 * `offsets` are the lengths along the chain to place points at.
 */
export function foldedChain(from: V3, to: V3, dir: V3, total: number, offsets: ArrayLike<number>, out: Curve): { radius: number; runs: [number, number]; side: V3 } {
  const u = unit(dir);
  const gap = sub(to, from);
  const along = dot(gap, u);
  const wide = sub(gap, scale(u, along));
  const radius = length(wide) / 2;
  const v = radius > 1e-6 ? scale(wide, 0.5 / radius) : ([0, 0, 0] as V3);
  const arc = Math.PI * radius;
  const straight = Math.max(0, total - arc);
  // Run from `from`, then from `to`, so that both reach the same fold.
  const a = Math.min(straight, Math.max(0, (straight + along) / 2));
  const b = straight - a;
  const center = add(add(from, scale(u, a)), scale(v, radius));
  for (let i = 0; i < out.count; i++) {
    const s = offsets[i];
    if (s <= a) out.set(i, add(from, scale(u, s)), u);
    else if (s <= a + arc && radius > 0) {
      const t = (s - a) / radius;
      const c = Math.cos(t), n = Math.sin(t);
      out.set(i, add(center, add(scale(v, -c * radius), scale(u, n * radius))), add(scale(v, n), scale(u, c)));
    } else out.set(i, add(to, scale(u, b - (s - a - arc))), scale(u, -1));
  }
  return { radius, runs: [a, b], side: unit(cross(u, v)) };
}

/**
 * The pivots of a chain of stiff links, `pitch` apart, folded over between two ends as above. Fills
 * `out` with one more point than there are links; heading i runs from pivot i to the next. In the
 * fold a link cuts the corner, so the path is a little longer than the links. Returns the fold's
 * axis and how far the last pivot is from its end, in mm.
 */
export function chainPivots(from: V3, to: V3, dir: V3, pitch: number, out: Curve): { side: V3; miss: number } {
  const n = out.count - 1, P = out.points, H = out.headings, u = unit(dir);
  const gx = to[0] - from[0], gy = to[1] - from[1], gz = to[2] - from[2], along = gx * u[0] + gy * u[1] + gz * u[2];
  const wx = gx - u[0] * along, wy = gy - u[1] * along, wz = gz - u[2] * along, wide = Math.hypot(wx, wy, wz) || 1e-6, r = wide / 2;
  const v: V3 = [wx / wide, wy / wide, wz / wide], arc = Math.PI * r, step = 2 * r * Math.asin(Math.min(1, pitch / (2 * r)));
  // Where the path is after s mm, as distances along the runs and across them.
  let run = 0, p = 0, q = 0;
  const place = (s: number) => {
    if (s <= run) { p = s; q = 0; }
    else if (s < run + arc) { const t = (s - run) / r; p = run + r * Math.sin(t); q = r - r * Math.cos(t); }
    else { p = run - (s - run - arc); q = wide; }
  };
  run = Math.max(0, (n * pitch - (arc / step) * pitch + along) / 2);
  let miss = 0;
  for (let again = 0; again < 6; again++) {
    let s = 0, p0 = 0, q0 = 0;
    P[0] = from[0]; P[1] = from[1]; P[2] = from[2];
    for (let i = 1; i <= n; i++) {
      // Straight on, or round the fold, is exact. Across the join, close in on one pitch.
      let d = s >= run && s + step <= run + arc ? step : pitch;
      for (let k = 0; k < 8; k++) {
        place(s + d);
        const l = Math.hypot(p - p0, q - q0);
        if (Math.abs(l - pitch) < 1e-6) break;
        d += pitch - l;
      }
      s += d;
      P[i * 3] = from[0] + u[0] * p + v[0] * q; P[i * 3 + 1] = from[1] + u[1] * p + v[1] * q; P[i * 3 + 2] = from[2] + u[2] * p + v[2] * q;
      H[i * 3 - 3] = (P[i * 3] - P[i * 3 - 3]) / pitch; H[i * 3 - 2] = (P[i * 3 + 1] - P[i * 3 - 2]) / pitch; H[i * 3 - 1] = (P[i * 3 + 2] - P[i * 3 - 1]) / pitch;
      p0 = p; q0 = q;
    }
    miss = Math.hypot(p - along, q - wide);
    // A longer first run carries the last pivot further by twice as much.
    if (Math.abs(p - along) < 1e-4 || (run === 0 && p > along)) break;
    run = Math.max(0, run - (p - along) / 2);
  }
  H[n * 3] = H[n * 3 - 3]; H[n * 3 + 1] = H[n * 3 - 2]; H[n * 3 + 2] = H[n * 3 - 1];
  return { side: unit(cross(u, v)), miss };
}

/** A tube bends this wide where there's room, mm, and rises no more than this above its first end: the
 * printer's lid is there. */
const ROOMY = 90, OVER = 30;
/**
 * A tube that slides through its first end, so there's never more of it between the two than it
 * needs: a round bend, a straight run, and a round bend onto the other end. Both bends are as wide as
 * fits, and never tighter than `bend`. Returns its length.
 */
export function slidingTube(from: V3, dirFrom: V3, to: V3, dirTo: V3, bend: number, out: Curve): number {
  const a = unit(dirFrom), e = scale(unit(dirTo), -1), d = unit(sub(to, from)), turn = (p: V3, q: V3) => Math.acos(Math.max(-1, Math.min(1, dot(p, q))));
  let ta = 0, te = 0, run = 0;
  // The straight run's direction moves the corners it runs between, so close in on it.
  const lay = (r: number) => {
    for (let i = 0; i < 200; i++) {
      ta = r * Math.tan(Math.min(1.5, turn(a, d) / 2)); te = r * Math.tan(Math.min(1.5, turn(d, e) / 2));
      const x = to[0] - e[0] * te - from[0] - a[0] * ta, y = to[1] - e[1] * te - from[1] - a[1] * ta, z = to[2] - e[2] * te - from[2] - a[2] * ta, l = Math.hypot(x, y, z) || 1;
      const nx = d[0] + x / l, ny = d[1] + y / l, nz = d[2] + z / l, n = Math.hypot(nx, ny, nz) || 1, moved = Math.abs(nx / n - d[0]) + Math.abs(ny / n - d[1]) + Math.abs(nz / n - d[2]);
      d[0] = nx / n; d[1] = ny / n; d[2] = nz / n; run = l - ta - te;
      if (moved < 1e-9) break;
    }
    return run;
  };
  let r = Math.max(bend, Math.min(ROOMY, OVER - dot(sub(from, to), e)));
  if (lay(r) < 0) {
    let least = bend;
    for (let i = 0; i < 10; i++) { const half = (least + r) / 2; if (lay(half) < 0) r = half; else least = half; }
    lay(r = least);
  }
  const fa = turn(a, d), fe = turn(d, e), total = r * (fa + fe) + run, P = out.points, H = out.headings;
  const na = unit(sub(d, scale(a, dot(a, d)))), ne = unit(sub(e, scale(d, dot(d, e)))), p = add(from, scale(add(a, d), ta)), q = sub(to, scale(add(e, d), te));
  for (let i = 0; i < out.count; i++) {
    const s = (total * i) / (out.count - 1), last = s > r * fa + run, straight = !last && s > r * fa;
    const u = last ? d : a, n = last ? ne : na, o = last ? q : from, f = last ? (s - r * fa - run) / r : s / r, c = Math.cos(f), m = Math.sin(f);
    for (let k = 0; k < 3; k++) {
      P[i * 3 + k] = straight ? p[k] + d[k] * (s - r * fa) : o[k] + u[k] * r * m + n[k] * r * (1 - c);
      H[i * 3 + k] = straight ? d[k] : u[k] * c + n[k] * m;
    }
  }
  return total;
}

const FINE = 48;
/** Share of a cable's length its shoulders spread by when folded back on itself. */
const SPREAD = 0.4;
/**
 * A springy cable: leaves each end along its own direction and bows out until it's exactly as long
 * as it should be. Keeps its last answer, so a small move needs only a step or two.
 */
export class SpringyCable {
  private reach = 0;
  private readonly fine = new Float64Array((FINE + 1) * 3);
  private readonly sums = new Float64Array(FINE + 1);
  /** Its length. */
  total: number;
  constructor(total: number) { this.total = total; }

  private bend(a: V3, da: V3, b: V3, db: V3, k: number, w: V3): number {
    const F = this.fine;
    let sum = 0;
    for (let i = 0; i <= FINE; i++) {
      const t = i / FINE, m = 1 - t;
      const q1 = 5 * m * m * m * m * t, q2 = 10 * m * m * m * t * t, q3 = 10 * m * m * t * t * t, q4 = 5 * m * t * t * t * t;
      const w0 = m * m * m * m * m + q1 + q2, w3 = t * t * t * t * t + q4 + q3, w1 = (q1 + 2 * q2) * k, w2 = (q4 + 2 * q3) * k, w4 = q2 - q3;
      const o = i * 3;
      for (let c = 0; c < 3; c++) F[o + c] = a[c] * w0 + da[c] * w1 + db[c] * w2 + b[c] * w3 + w[c] * w4;
      if (i) sum += Math.hypot(F[o] - F[o - 3], F[o + 1] - F[o - 2], F[o + 2] - F[o - 1]);
      this.sums[i] = sum;
    }
    return sum;
  }

  /** `sag` pulls the middle that way, as gravity or a guide spring does. */
  solve(a: V3, dirA: V3, b: V3, dirB: V3, sag: V3 | undefined, out: Curve): void {
    const chord = length(sub(b, a));
    const lean: V3 = sag ? scale(unit(sag), 0.35) : [0, 0, 0];
    const da = unit(add(unit(dirA), lean)), db = unit(add(unit(dirB), lean));
    const want = Math.max(this.total, chord * 1.0005);
    // A cable folded back on itself opens into a teardrop. The shorter the gap for its length, the
    // wider its shoulders spread, away from the other end.
    const mean = add(da, db), ml = length(mean), line = sub(a, b), up: V3 = ml > 1e-3 ? scale(mean, 1 / ml) : [0, 0, 0];
    const flat = sub(line, scale(up, dot(line, up))), wide = length(flat);
    const open = Math.max(0, want * SPREAD - wide * 0.5) * Math.min(1, ml) * Math.min(1, wide / 20);
    const w = wide > 1e-6 ? scale(flat, open / wide) : ([0, 0, 0] as V3);
    // Length grows with reach, nearly in a line, so the secant method settles in a few steps.
    let k0 = this.reach || this.total * 0.4;
    let l0 = this.bend(a, da, b, db, k0, w);
    let k1 = Math.max(1, k0 + (want - l0) * 0.6);
    if (Math.abs(l0 - want) > want * 1e-5) {
      for (let i = 0; i < 14; i++) {
        const l1 = this.bend(a, da, b, db, k1, w);
        if (Math.abs(l1 - want) < want * 1e-5) { k0 = k1; break; }
        const slope = (l1 - l0) / (k1 - k0);
        const next = slope > 0.02 ? k1 - (l1 - want) / slope : k1 + (want - l1);
        k0 = k1; l0 = l1;
        k1 = Math.min(want * 2, Math.max(1, next));
        if (Math.abs(k1 - k0) < 1e-6) break;
      }
      this.reach = k1;
    }
    // Points evenly spaced in length.
    const F = this.fine, S = this.sums, whole = S[FINE];
    let j = 0;
    for (let i = 0; i < out.count; i++) {
      const s = (whole * i) / (out.count - 1);
      while (j < FINE - 1 && S[j + 1] < s) j++;
      const f = Math.min(1, Math.max(0, (s - S[j]) / (S[j + 1] - S[j] || 1)));
      for (let c = 0; c < 3; c++) out.points[i * 3 + c] = F[j * 3 + c] + (F[j * 3 + 3 + c] - F[j * 3 + c]) * f;
    }
    const P = out.points, H = out.headings, n = out.count;
    for (let i = 0; i < n; i++) {
      const p = Math.max(0, i - 1) * 3, q = Math.min(n - 1, i + 1) * 3;
      const x = P[q] - P[p], y = P[q + 1] - P[p + 1], z = P[q + 2] - P[p + 2], l = Math.hypot(x, y, z) || 1;
      H[i * 3] = x / l; H[i * 3 + 1] = y / l; H[i * 3 + 2] = z / l;
    }
    H.set(da, 0);
    H[(n - 1) * 3] = -db[0]; H[(n - 1) * 3 + 1] = -db[1]; H[(n - 1) * 3 + 2] = -db[2];
  }
}
