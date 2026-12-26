// Small vector and rigid-transform helpers, so the kinematics don't need three.js.
import type { V3 } from './structure.ts';

export const TAU = Math.PI * 2;
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: V3): V3 => scale(a, 1 / (length(a) || 1));
/** Angle folded into -pi..pi. */
export const fold = (a: number) => a - TAU * Math.round(a / TAU);
export const smoothstep = (lo: number, hi: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

/** Two directions that make a right-handed set with `n`: across(n)[0] x across(n)[1] = n. */
export function across(n: V3): [V3, V3] {
  const u = unit(n);
  // Prefer the printer's own axes, so numbers stay readable: +Z gives X and Y.
  const helper: V3 = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const a = unit(sub(helper, scale(u, dot(helper, u))));
  return [a, cross(u, a)];
}

/** Rigid transform as 12 numbers: three rows of rotation, then the shift. */
export type Rigid = Float64Array;
export const rigid = (): Rigid => { const m = new Float64Array(12); m[0] = m[4] = m[8] = 1; return m; };

export function multiply(a: Rigid, b: Rigid, out: Rigid): Rigid {
  for (let r = 0; r < 3; r++) {
    const x = a[r * 3], y = a[r * 3 + 1], z = a[r * 3 + 2];
    TMP[r * 3] = x * b[0] + y * b[3] + z * b[6];
    TMP[r * 3 + 1] = x * b[1] + y * b[4] + z * b[7];
    TMP[r * 3 + 2] = x * b[2] + y * b[5] + z * b[8];
    TMP[9 + r] = x * b[9] + y * b[10] + z * b[11] + a[9 + r];
  }
  out.set(TMP);
  return out;
}
const TMP = new Float64Array(12);

export const applyInto = (m: Rigid, p: ArrayLike<number>, out: V3): V3 => {
  const x = p[0], y = p[1], z = p[2];
  out[0] = m[0] * x + m[1] * y + m[2] * z + m[9];
  out[1] = m[3] * x + m[4] * y + m[5] * z + m[10];
  out[2] = m[6] * x + m[7] * y + m[8] * z + m[11];
  return out;
};
export const apply = (m: Rigid, p: V3): V3 => applyInto(m, p, [0, 0, 0]);
export const rotate = (m: Rigid, p: V3): V3 => [
  m[0] * p[0] + m[1] * p[1] + m[2] * p[2], m[3] * p[0] + m[4] * p[1] + m[5] * p[2], m[6] * p[0] + m[7] * p[1] + m[8] * p[2],
];
/** The transform backwards. */
export const unapplyInto = (m: Rigid, p: ArrayLike<number>, out: V3): V3 => {
  const x = p[0] - m[9], y = p[1] - m[10], z = p[2] - m[11];
  out[0] = m[0] * x + m[3] * y + m[6] * z;
  out[1] = m[1] * x + m[4] * y + m[7] * z;
  out[2] = m[2] * x + m[5] * y + m[8] * z;
  return out;
};
