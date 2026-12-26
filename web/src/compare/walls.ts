// The part of a print that can be compared with a model: outer walls, overhang walls and top
// surfaces. Taken from the bead records as they come, a slice at a time, so the rest needn't be kept.

export const OUTER = 1, INNER = 2, TOP = 10, OVERHANG = 11;
/** Kinds that make up the object itself: not support, skirt, purge or strings. */
const OBJECT = [1, 2, 3, 4, 6, 10, 11];

/** Plan view of the bed in half-millimeter squares, with room around it. */
export const CELL = 0.5, SIDE = 1600, EDGE = -100;
export const cellOf = (x: number, y: number): number => {
  const i = Math.floor((x - EDGE) / CELL), j = Math.floor((y - EDGE) / CELL);
  return i < 0 || j < 0 || i >= SIDE || j >= SIDE ? -1 : j * SIDE + i;
};

/** `touches` bits: a bead's neighbor in the print shares its end and is an inner wall. */
const BEFORE_INNER = 1, AFTER_INNER = 2;

export class Walls {
  /** Beads looked at so far, of every kind. */
  seen = 0;
  /** Beads kept. */
  count = 0;
  /** Eight numbers a bead: start and end of its top edge, width, height, mm. */
  at = new Float32Array(1 << 15);
  kind = new Uint8Array(1 << 12);
  /** Its number in the print. */
  index = new Uint32Array(1 << 12);
  touches = new Uint8Array(1 << 12);
  /** Where the object is, seen from above. */
  readonly plan = new Uint8Array(SIDE * SIDE);
  /** Height of the highest plastic in each square. */
  readonly roof = new Float32Array(SIDE * SIDE);
  /** Which kinds came, by number. */
  readonly kinds = new Uint32Array(256);

  private readonly last = new Float32Array(3);
  private lastKind = 0;
  private lastKept = false;

  /** Records of the next beads: eight 4-byte values each. */
  add(f: Float32Array): void {
    const n = Math.floor(f.length / 8);
    const u = new Uint32Array(f.buffer, f.byteOffset, n * 8);
    const { last, roof, plan, kinds } = this;
    for (let i = 0; i < n; i++) {
      const o = i * 8;
      const kind = u[o + 7] >>> 24;
      kinds[kind]++;
      const x0 = f[o], y0 = f[o + 1], z0 = f[o + 2], x1 = f[o + 3], y1 = f[o + 4], z1 = f[o + 5];
      const touches = Math.abs(x0 - last[0]) + Math.abs(y0 - last[1]) < 0.03 && Math.abs(z0 - last[2]) < 0.03;
      if (this.lastKept && touches && kind === INNER) this.touches[this.count - 1] |= AFTER_INNER;
      this.lastKept = false;
      if (OBJECT.includes(kind)) {
        const long = Math.hypot(x1 - x0, y1 - y0), w = (u[o + 6] & 0xffff) * 0.001;
        const steps = Math.max(1, Math.ceil(long / 0.4));
        const sx = long > 1e-6 ? (-(y1 - y0) / long) * w * 0.35 : 0, sy = long > 1e-6 ? ((x1 - x0) / long) * w * 0.35 : 0;
        for (let k = 0; k <= steps; k++) {
          const x = x0 + ((x1 - x0) * k) / steps, y = y0 + ((y1 - y0) * k) / steps;
          for (let e = -1; e <= 1; e++) {
            const c = cellOf(x + sx * e, y + sy * e);
            if (c < 0) continue;
            if (e === 0) plan[c] = 1;
            if (z0 > roof[c]) roof[c] = z0;
          }
        }
        if ((kind === OUTER || kind === OVERHANG || kind === TOP) && long > 1e-4 && w > 0) {
          const c = this.count++;
          if (this.count * 8 > this.at.length) this.grow();
          this.at.set(f.subarray(o, o + 6), c * 8);
          this.at[c * 8 + 6] = w;
          this.at[c * 8 + 7] = (u[o + 6] >>> 16) * 0.001;
          this.kind[c] = kind;
          this.index[c] = this.seen + i;
          this.touches[c] = touches && this.lastKind === INNER ? BEFORE_INNER : 0;
          this.lastKept = true;
        }
      }
      last[0] = x1;
      last[1] = y1;
      last[2] = z1;
      this.lastKind = kind;
    }
    this.seen += n;
  }

  /** True if bead `k` carries on from bead `k - 1` as one line of plastic. */
  follows(k: number): boolean {
    if (k <= 0 || k >= this.count || this.index[k] !== this.index[k - 1] + 1) return false;
    if ((this.kind[k] === TOP) !== (this.kind[k - 1] === TOP)) return false;
    const a = this.at, o = k * 8, p = o - 8;
    return Math.abs(a[o] - a[p + 3]) + Math.abs(a[o + 1] - a[p + 4]) < 0.03 && Math.abs(a[o + 2] - a[p + 5]) < 0.03;
  }

  private grow(): void {
    const n = this.kind.length * 2;
    const more = <T extends Float32Array | Uint8Array | Uint32Array>(a: T, size: number): T => {
      const b = new (a.constructor as new (n: number) => T)(size);
      b.set(a);
      return b;
    };
    this.at = more(this.at, n * 8);
    this.kind = more(this.kind, n);
    this.index = more(this.index, n);
    this.touches = more(this.touches, n);
  }
}

/** Numbers the separate objects on the bed: squares that touch belong together. 0 is empty bed. */
export function islands(plan: Uint8Array): { of: Uint16Array; count: number } {
  const of = new Uint16Array(plan.length);
  const todo = new Uint32Array(plan.length);
  let count = 0;
  for (let s = 0; s < plan.length; s++) {
    if (!plan[s] || of[s] || count >= 65535) continue;
    of[s] = ++count;
    let n = 0;
    todo[n++] = s;
    while (n) {
      const c = todo[--n], i = c % SIDE, j = (c - i) / SIDE;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const x = i + di, y = j + dj;
          if (x < 0 || y < 0 || x >= SIDE || y >= SIDE) continue;
          const d = y * SIDE + x;
          if (plan[d] && !of[d]) {
            of[d] = count;
            todo[n++] = d;
          }
        }
      }
    }
  }
  return { of, count };
}
