// Turns a list of straight moves into speeds, the way Klipper's toolhead does: full trapezoids,
// corners taken at a speed set by square_corner_velocity, looking ahead over the whole list.

export interface Move {
  to: [number, number, number];
  /** mm/s */
  speed: number;
  /** Filament pushed, mm. */
  e?: number;
  /** Lays a bead of this kind while moving. */
  bead?: { kind: number; width: number; height: number };
  accel?: number;
  /** Called as the move starts. */
  mark?: () => void;
}

export interface PlannedMove extends Move {
  from: [number, number, number];
  dir: [number, number, number];
  length: number;
  a: number; v0: number; vc: number; v1: number;
  t1: number; t2: number; t3: number;
}

export interface Limits { accel: number; scv: number; vz: number; az: number }
export const LIMITS: Limits = { accel: 5000, scv: 5, vz: 15, az: 350 };

export function plan(start: [number, number, number], moves: Move[], lim: Limits = LIMITS): PlannedMove[] {
  const out: PlannedMove[] = [];
  let at = start;
  for (const m of moves) {
    const d: [number, number, number] = [m.to[0] - at[0], m.to[1] - at[1], m.to[2] - at[2]];
    let length = Math.hypot(...d), v = m.speed, a = m.accel ?? lim.accel;
    if (length < 1e-6) {
      length = Math.abs(m.e ?? 0); // retraction: filament only
      if (length < 1e-6) { m.mark?.(); continue; }
    }
    const dir: [number, number, number] = [d[0] / length, d[1] / length, d[2] / length];
    const z = Math.abs(dir[2]);
    if (z > 1e-6) { v = Math.min(v, lim.vz / z); a = Math.min(a, lim.az / z); }
    out.push({ ...m, from: at, dir, length, a, v0: 0, vc: v, v1: 0, t1: 0, t2: 0, t3: 0 });
    at = m.to;
  }
  // Fastest each corner may be taken.
  const jd = (a: number) => (lim.scv * lim.scv * (Math.SQRT2 - 1)) / a;
  const corner = new Float64Array(out.length + 1); // speed squared entering move i
  for (let i = 1; i < out.length; i++) {
    const p = out[i - 1], q = out[i];
    if (!p.dir.some(Boolean) || !q.dir.some(Boolean)) continue;
    const cos = -(p.dir[0] * q.dir[0] + p.dir[1] * q.dir[1] + p.dir[2] * q.dir[2]);
    if (cos > 0.999999) continue;
    const s = Math.sqrt(Math.max(0.5 * (1 - cos), 0));
    let v2 = Math.min(p.vc * p.vc, q.vc * q.vc);
    if (s < 0.999999) {
      const r = s / (1 - s), tan = s / Math.sqrt(0.5 * (1 + cos) || 1e-12);
      v2 = Math.min(v2, r * jd(p.a) * p.a, r * jd(q.a) * q.a, 0.5 * p.length * tan * p.a, 0.5 * q.length * tan * q.a);
    }
    corner[i] = v2;
  }
  for (let i = out.length - 1; i >= 0; i--) corner[i] = Math.min(corner[i], corner[i + 1] + 2 * out[i].a * out[i].length);
  for (let i = 0; i < out.length; i++) corner[i + 1] = Math.min(corner[i + 1], corner[i] + 2 * out[i].a * out[i].length);
  for (let i = 0; i < out.length; i++) {
    const m = out[i], v02 = corner[i], v12 = corner[i + 1];
    const peak = Math.min(m.vc * m.vc, (v02 + v12) / 2 + m.a * m.length);
    m.v0 = Math.sqrt(v02); m.v1 = Math.sqrt(v12); m.vc = Math.sqrt(peak);
    m.t1 = (m.vc - m.v0) / m.a; m.t3 = (m.vc - m.v1) / m.a;
    const rest = m.length - (peak - v02) / (2 * m.a) - (peak - v12) / (2 * m.a);
    m.t2 = Math.max(0, rest) / m.vc;
  }
  return out;
}

export const duration = (m: PlannedMove) => m.t1 + m.t2 + m.t3;
/** Distance along the move after `t` seconds. */
export function travel(m: PlannedMove, t: number): number {
  if (t <= 0) return 0;
  if (t < m.t1) return m.v0 * t + (m.a * t * t) / 2;
  const d1 = ((m.v0 + m.vc) / 2) * m.t1;
  if (t < m.t1 + m.t2) return d1 + m.vc * (t - m.t1);
  const u = Math.min(m.t3, t - m.t1 - m.t2);
  return Math.min(m.length, d1 + m.vc * m.t2 + m.vc * u - (m.a * u * u) / 2);
}
