// Turns sliced G-code into the 32-byte bead records of docs/architecture.md.
//
// A bench tool only: in the finished product the beads come from the simulator. It reads the
// comments OrcaSlicer, PrusaSlicer and SuperSlicer write (;TYPE: ;WIDTH: ;HEIGHT:), works on raw
// bytes and makes no strings per line, so it handles over 100 MB a second.
//
//   const c = new GcodeToBeads(bytes => ...);   // whole records, reused buffer: copy or send it
//   c.push(chunk); c.push(chunk); c.finish();

export const BEAD_BYTES = 32;

export const KIND = {
  unknown: 0,
  outerWall: 1,
  innerWall: 2,
  solid: 3,
  sparse: 4,
  support: 5,
  bridge: 6,
  skirt: 7,
  purge: 8,
  string: 9,
  topSurface: 10,
  overhangWall: 11,
} as const;

// Matched in order against the lower-cased text after ";TYPE:".
const KIND_WORDS: [string, number][] = [
  ['bridge', KIND.bridge],
  ['outer wall', KIND.outerWall],
  ['external perimeter', KIND.outerWall],
  ['overhang', KIND.overhangWall],
  ['thin wall', KIND.outerWall],
  ['inner wall', KIND.innerWall],
  ['perimeter', KIND.innerWall],
  ['support', KIND.support],
  ['skirt', KIND.skirt],
  ['brim', KIND.skirt],
  ['prime tower', KIND.purge],
  ['wipe tower', KIND.purge],
  ['custom', KIND.purge],
  ['sparse', KIND.sparse],
  ['internal infill', KIND.sparse],
  ['top ', KIND.topSurface],
  ['ironing', KIND.topSurface],
  ['solid', KIND.solid],
  ['surface', KIND.solid],
  ['gap', KIND.solid],
];

export function kindOf(typeText: string): number {
  const t = typeText.trim().toLowerCase();
  for (const [word, kind] of KIND_WORDS) if (t.includes(word)) return kind;
  return KIND.unknown;
}

const NL = 10;
const SEMI = 59;
const decoder = new TextDecoder();

export interface ConvertOptions {
  /** Records per callback. */
  batch?: number;
  filamentDiameter?: number;
  nozzleDiameter?: number;
}

export class GcodeToBeads {
  beads = 0;
  lines = 0;
  /** Lines this converter does not understand and that could have moved the head. */
  ignoredArcs = 0;

  private readonly emit: (bytes: Uint8Array) => void;
  private readonly buf: ArrayBuffer;
  private readonly f32: Float32Array;
  private readonly u16: Uint16Array;
  private readonly u8: Uint8Array;
  private readonly batch: number;
  private readonly filamentArea: number;
  private n = 0;
  private rest = new Uint8Array(0);

  private x = 0;
  private y = 0;
  private z = 0;
  private e = 0;
  private absolute = true;
  private absoluteE = true;
  private kind = 0;
  private width = 0;
  private height = 0.2;
  private temp = 0;
  private tool = 0;
  private readonly nozzle: number;

  constructor(emit: (bytes: Uint8Array) => void, options: ConvertOptions = {}) {
    this.emit = emit;
    this.batch = options.batch ?? 65536;
    const d = options.filamentDiameter ?? 1.75;
    this.nozzle = options.nozzleDiameter ?? 0.4;
    this.filamentArea = (Math.PI * d * d) / 4;
    this.buf = new ArrayBuffer(this.batch * BEAD_BYTES);
    this.f32 = new Float32Array(this.buf);
    this.u16 = new Uint16Array(this.buf);
    this.u8 = new Uint8Array(this.buf);
  }

  push(chunk: Uint8Array): void {
    let start = 0;
    if (this.rest.length > 0) {
      const nl = chunk.indexOf(NL);
      const head = nl < 0 ? chunk : chunk.subarray(0, nl);
      const joined = new Uint8Array(this.rest.length + head.length);
      joined.set(this.rest);
      joined.set(head, this.rest.length);
      if (nl < 0) {
        this.rest = joined;
        return;
      }
      this.line(joined, 0, joined.length);
      this.rest = new Uint8Array(0);
      start = nl + 1;
    }
    const end = chunk.length;
    let i = start;
    for (;;) {
      const nl = chunk.indexOf(NL, i);
      if (nl < 0 || nl >= end) break;
      if (nl > i) this.line(chunk, i, nl);
      i = nl + 1;
    }
    if (i < end) this.rest = chunk.slice(i);
  }

  finish(): void {
    if (this.rest.length > 0) this.line(this.rest, 0, this.rest.length);
    this.rest = new Uint8Array(0);
    this.flush();
  }

  private flush(): void {
    if (this.n > 0) this.emit(this.u8.subarray(0, this.n * BEAD_BYTES));
    this.n = 0;
  }

  private line(b: Uint8Array, i: number, end: number): void {
    this.lines++;
    const c = b[i];
    if (c === 71 /* G */) this.gLine(b, i + 1, end);
    else if (c === SEMI) this.comment(b, i + 1, end);
    else if (c === 77 /* M */) this.mLine(b, i + 1, end);
    else if (c === 84 /* T */) {
      const d = b[i + 1] - 48;
      if (d >= 0 && d <= 9) this.tool = parseInt(decoder.decode(b.subarray(i + 1, end)), 10) & 255;
    }
  }

  private comment(b: Uint8Array, i: number, end: number): void {
    // ;TYPE: ;WIDTH: ;HEIGHT:
    if (b[i] === 84 && b[i + 1] === 89 && b[i + 4] === 58) {
      this.kind = kindOf(decoder.decode(b.subarray(i + 5, end)));
    } else if (b[i] === 87 && b[i + 1] === 73 && b[i + 2] === 68 && b[i + 5] === 58) {
      this.width = parseFloat(decoder.decode(b.subarray(i + 6, end))) || 0;
    } else if (b[i] === 72 && b[i + 1] === 69 && b[i + 6] === 58) {
      this.height = parseFloat(decoder.decode(b.subarray(i + 7, end))) || this.height;
    }
  }

  private mLine(b: Uint8Array, i: number, end: number): void {
    const text = decoder.decode(b.subarray(i, Math.min(end, i + 40)));
    const code = parseInt(text, 10);
    if (code === 82) this.absoluteE = true;
    else if (code === 83) this.absoluteE = false;
    else if (code === 104 || code === 109) {
      const s = /^\d+[^;]*?S(\d+(?:\.\d+)?)/.exec(text);
      if (s) this.temp = parseFloat(s[1]);
    }
  }

  private gLine(b: Uint8Array, i: number, end: number): void {
    let code = 0;
    while (i < end) {
      const d = b[i] - 48;
      if (d < 0 || d > 9) break;
      code = code * 10 + d;
      i++;
    }
    if (code === 90) this.absolute = true;
    else if (code === 91) this.absolute = false;
    if (code > 3 && code !== 92) return;

    let nx = NaN;
    let ny = NaN;
    let nz = NaN;
    let ne = NaN;
    let ci = 0;
    let cj = 0;
    while (i < end) {
      const letter = b[i++];
      if (letter === SEMI) break;
      if (letter <= 32) continue;
      // Number: sign, digits, point, digits.
      let sign = 1;
      if (b[i] === 45) {
        sign = -1;
        i++;
      } else if (b[i] === 43) i++;
      let mant = 0;
      let scale = 1;
      while (i < end) {
        const d = b[i] - 48;
        if (d < 0 || d > 9) break;
        mant = mant * 10 + d;
        i++;
      }
      if (b[i] === 46 && i < end) {
        i++;
        while (i < end) {
          const d = b[i] - 48;
          if (d < 0 || d > 9) break;
          mant = mant * 10 + d;
          scale *= 10;
          i++;
        }
      }
      const v = (sign * mant) / scale;
      if (letter === 88) nx = v;
      else if (letter === 89) ny = v;
      else if (letter === 90) nz = v;
      else if (letter === 69) ne = v;
      else if (letter === 73) ci = v;
      else if (letter === 74) cj = v;
    }

    if (code === 92) {
      if (ne === ne) this.e = ne;
      if (nx === nx) this.x = nx;
      if (ny === ny) this.y = ny;
      if (nz === nz) this.z = nz;
      return;
    }

    const x0 = this.x;
    const y0 = this.y;
    const z0 = this.z;
    if (this.absolute) {
      if (nx === nx) this.x = nx;
      if (ny === ny) this.y = ny;
      if (nz === nz) this.z = nz;
    } else {
      if (nx === nx) this.x += nx;
      if (ny === ny) this.y += ny;
      if (nz === nz) this.z += nz;
    }
    let de = 0;
    if (ne === ne) {
      if (this.absoluteE) {
        de = ne - this.e;
        this.e = ne;
      } else de = ne;
    }
    if (de <= 0) return;
    if (code <= 1) {
      const dx = this.x - x0;
      const dy = this.y - y0;
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) this.bead(x0, y0, z0, this.x, this.y, this.z, len, de);
      return;
    }
    this.arc(x0, y0, z0, ci, cj, code === 2, de);
  }

  private arc(x0: number, y0: number, z0: number, i: number, j: number, cw: boolean, de: number) {
    const cx = x0 + i;
    const cy = y0 + j;
    const r = Math.hypot(i, j);
    if (r < 1e-6) {
      this.ignoredArcs++;
      return;
    }
    const a0 = Math.atan2(y0 - cy, x0 - cx);
    let sweep = Math.atan2(this.y - cy, this.x - cx) - a0;
    if (cw && sweep >= 0) sweep -= 2 * Math.PI;
    if (!cw && sweep <= 0) sweep += 2 * Math.PI;
    // Chords within 0.005 mm of the arc.
    const step = 2 * Math.acos(Math.max(0, 1 - 0.005 / Math.max(r, 0.005)));
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / step));
    let px = x0;
    let py = y0;
    let pz = z0;
    for (let k = 1; k <= n; k++) {
      const a = a0 + (sweep * k) / n;
      const qx = k === n ? this.x : cx + r * Math.cos(a);
      const qy = k === n ? this.y : cy + r * Math.sin(a);
      const qz = z0 + ((this.z - z0) * k) / n;
      this.bead(px, py, pz, qx, qy, qz, Math.hypot(qx - px, qy - py), de / n);
      px = qx;
      py = qy;
      pz = qz;
    }
  }

  private bead(
    x0: number, y0: number, z0: number, x1: number, y1: number, z1: number,
    len: number, de: number,
  ): void {
    const h = this.height;
    let w = this.width;
    if (w <= 0) {
      // No comment: from the flow, for a flat-topped bead with round sides.
      const area = (de * this.filamentArea) / Math.max(len, 1e-3);
      w = Math.min(Math.max(area / h + h * (1 - Math.PI / 4), this.nozzle * 0.5), this.nozzle * 3);
    }
    const f = this.n * 8;
    this.f32[f] = x0;
    this.f32[f + 1] = y0;
    this.f32[f + 2] = z0;
    this.f32[f + 3] = x1;
    this.f32[f + 4] = y1;
    this.f32[f + 5] = z1;
    const s = this.n * 16;
    this.u16[s + 12] = Math.round(w * 1000);
    this.u16[s + 13] = Math.round(h * 1000);
    this.u16[s + 14] = Math.round(this.temp * 10);
    this.u8[this.n * 32 + 30] = this.tool;
    this.u8[this.n * 32 + 31] = this.kind;
    this.beads++;
    if (++this.n === this.batch) this.flush();
  }
}
