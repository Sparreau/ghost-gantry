// A belt as straight runs and arcs round wheels, in the belt's own flat plane.
// Radii are signed: positive curls left (the wheel is on the left as the path goes by), negative
// curls right. Zero is a point: the clamp at the end of an open belt.
import { TAU, fold } from './math.ts';

/** Where the belt meets one wheel. */
export interface Touch {
  x: number; y: number;
  /** Signed pitch radius. */
  r: number;
  /** Length along the belt where it reaches the wheel. */
  s: number;
  /** Direction from the wheel's center to where the belt reaches it. Doesn't jump by a turn. */
  angle: number;
  /** How far round it goes, always positive. */
  wrap: number;
}

/** Floats for one run or arc: x, y, r, start length, then dx, dy, 0, length or angle, 0, 0, length. */
export const SEGMENT = 8;

export class BeltPath {
  readonly touches: Touch[];
  readonly closed: boolean;
  /** Runs and arcs in order, SEGMENT numbers each: x, y, r, s, a, b, 0, length. A run has r = 0,
   * starts at x, y and heads a, b. An arc has its center at x, y and starts at angle a. */
  readonly segments: Float64Array;
  segmentCount = 0;
  length = 0;
  private settled = false;
  /** Heading of the run that leaves each touch, and its length. */
  private readonly dir: Float64Array;

  constructor(radii: number[], closed: boolean) {
    this.closed = closed;
    this.touches = radii.map((r) => ({ x: 0, y: 0, r, s: 0, angle: 0, wrap: 0 }));
    this.segments = new Float64Array(SEGMENT * (radii.length * 2 + 1));
    this.dir = new Float64Array(radii.length * 3);
  }

  /** Works everything out again after the touches' x and y have moved. */
  solve(): void {
    const { touches: T, dir, segments: S, closed } = this;
    const n = T.length;
    const runs = closed ? n : n - 1;
    for (let i = 0; i < runs; i++) {
      const p = T[i], q = T[(i + 1) % n];
      const dx = q.x - p.x, dy = q.y - p.y, d2 = dx * dx + dy * dy, dr = q.r - p.r;
      const run = Math.sqrt(Math.max(0, d2 - dr * dr));
      // The line that touches both circles, each on its own side.
      dir[i * 3] = (run * dx + dr * dy) / d2;
      dir[i * 3 + 1] = (run * dy - dr * dx) / d2;
      dir[i * 3 + 2] = run;
    }
    let s = 0, k = 0;
    const put = (x: number, y: number, r: number, a: number, b: number, len: number) => {
      const o = k++ * SEGMENT;
      S[o] = x; S[o + 1] = y; S[o + 2] = r; S[o + 3] = s; S[o + 4] = a; S[o + 5] = b; S[o + 7] = len;
      s += len;
    };
    for (let i = 0; i < n; i++) {
      const t = T[i];
      const inn = closed ? (i + n - 1) % n : i - 1;
      const hasIn = inn >= 0, hasOut = i < runs;
      t.s = s;
      if (t.r !== 0 && hasIn && hasOut) {
        const ix = dir[inn * 3], iy = dir[inn * 3 + 1], ox = dir[i * 3], oy = dir[i * 3 + 1];
        // Center to contact is square to the run: to its right for a left-hand curl.
        const side = Math.sign(t.r);
        const angle = Math.atan2(-ix * side, iy * side);
        const turn = Math.atan2(ix * oy - iy * ox, ix * ox + iy * oy) * side;
        if (this.settled) {
          t.angle += fold(angle - t.angle);
          t.wrap += fold(turn - t.wrap);
        } else {
          t.angle = angle;
          t.wrap = turn < -1e-9 ? turn + TAU : Math.max(0, turn);
        }
        put(t.x, t.y, t.r, t.angle, 0, Math.abs(t.r) * t.wrap);
      }
      if (hasOut) {
        const ox = dir[i * 3], oy = dir[i * 3 + 1];
        put(t.x + t.r * oy, t.y - t.r * ox, 0, ox, oy, dir[i * 3 + 2]);
      }
    }
    this.segmentCount = k;
    this.length = s;
    this.settled = true;
  }

  /** Point and heading at `s` along the belt: [x, y, heading x, heading y]. */
  at(s: number, out: [number, number, number, number] = [0, 0, 0, 0]): [number, number, number, number] {
    if (this.closed) s -= Math.floor(s / this.length) * this.length;
    const S = this.segments;
    let i = 0;
    while (i + 1 < this.segmentCount && S[(i + 1) * SEGMENT + 3] <= s) i++;
    const o = i * SEGMENT, r = S[o + 2], d = s - S[o + 3];
    if (r === 0) {
      out[0] = S[o] + S[o + 4] * d; out[1] = S[o + 1] + S[o + 5] * d; out[2] = S[o + 4]; out[3] = S[o + 5];
    } else {
      const a = S[o + 4] + d / r, R = Math.abs(r), side = Math.sign(r);
      const c = Math.cos(a), sn = Math.sin(a);
      out[0] = S[o] + R * c; out[1] = S[o + 1] + R * sn; out[2] = -sn * side; out[3] = c * side;
    }
    return out;
  }

  /** The belt length that sits at a fixed direction of wheel `i`, less a constant. When it changes
   * by d, the belt has slipped past the wheel's mounting by -d, so the wheel has turned by
   * -d / r about the plane's normal. */
  phase(i: number): number {
    const t = this.touches[i];
    return t.s - t.r * t.angle;
  }
}
