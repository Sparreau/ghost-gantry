// A quick look's timeline and beads, as far as they've been read, and the state of the printer at any
// moment of them: the same state a live printer gives.
import type { LiveState } from '../live/history.ts';
import { BEAD_BYTES, type Laying, type PrintStatus, type Tool } from '../live/protocol.ts';
import type { Past } from '../live/source.ts';
import { COLUMN_NAMES, type ColumnName, type QuickHeader } from './format.ts';

type Columns = { t: Float64Array; extruder: Float64Array; file: Uint32Array; beads_done: Uint32Array; x: Float32Array; y: Float32Array; z: Float32Array };
const EMPTY = (n: number): Columns => ({ t: new Float64Array(n), extruder: new Float64Array(n), file: new Uint32Array(n), beads_done: new Uint32Array(n), x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n) });

/** Most rows to look through for one bead. */
const LOOK = 400;
/** A bead shows once the nozzle is this far along it, in mm. */
const LEAST = 0.05;

export class Timeline implements Past {
  /** Rows and beads read so far. */
  rows = 0;
  beads = 0;
  header: QuickHeader;
  /** Why nothing more will come, if it was never finished. */
  broken: string | null = null;
  private columns: Columns = EMPTY(0);
  private records = new ArrayBuffer(0);
  private floats = new Float32Array(0);
  private shorts = new Uint16Array(0);
  private bytes = new Uint8Array(0);
  private hint = 0;
  /** When the last few beads looked at begin and end. */
  private readonly spans = Array.from({ length: 16 }, () => ({ bead: -1, begin: 0, end: 0 }));
  private readonly laid: Laying = [0, 0, 0, 0, 0, 0, 0, 0];
  private readonly print: PrintStatus & { stage: string; message: string };
  private readonly out: LiveState;

  constructor(header: QuickHeader) {
    this.header = header;
    this.print = { state: 'printing', file: header.made?.gcode.name ?? '', progress: 0, message: '', stage: '' };
    this.out = {
      t: 0, motors: Object.fromEntries(header.motors.map((m) => [m, 0])), xyz: new Float64Array(3), gantry: new Float64Array(4), tap: 0,
      temps: {}, targets: {}, fans: {}, fanRun: {}, leds: {}, displays: {}, tones: {}, print: this.print, tools: {}, changer: null, drivers: {}, plate: 0, beads: 0, laying: null, moved: null,
    };
  }

  get empty(): boolean { return this.rows === 0; }
  get oldest(): number { return 0; }
  /** The end of the print as soon as that's known, even if the rows before it are still being read. */
  get newest(): number { return this.header.done ? this.header.t : this.rows ? this.columns.t[this.rows - 1] : 0; }
  get growing(): boolean { return !this.header.done && this.broken === null; }

  /** Makes room, so that adding doesn't copy everything again and again. */
  reserve(rows: number, beads: number): void {
    if (rows > this.columns.t.length) {
      const more = EMPTY(rows);
      for (const n of COLUMN_NAMES) more[n].set(this.columns[n].subarray(0, this.rows));
      this.columns = more;
    }
    if (beads * BEAD_BYTES > this.records.byteLength) {
      const more = new ArrayBuffer(beads * BEAD_BYTES);
      new Uint8Array(more).set(this.bytes.subarray(0, this.beads * BEAD_BYTES));
      this.records = more; this.floats = new Float32Array(more); this.shorts = new Uint16Array(more); this.bytes = new Uint8Array(more);
    }
  }

  /** Adds the next rows: every column's bytes, for the same rows. */
  addRows(parts: Record<ColumnName, ArrayBuffer>): void {
    const n = parts.t.byteLength / 8, need = this.rows + n;
    if (need > this.columns.t.length) this.reserve(Math.max(need, Math.ceil(this.columns.t.length * 1.6)), 0);
    const C = this.columns;
    C.t.set(new Float64Array(parts.t), this.rows); C.extruder.set(new Float64Array(parts.extruder), this.rows);
    C.file.set(new Uint32Array(parts.file), this.rows); C.beads_done.set(new Uint32Array(parts.beads_done), this.rows);
    C.x.set(new Float32Array(parts.x), this.rows); C.y.set(new Float32Array(parts.y), this.rows); C.z.set(new Float32Array(parts.z), this.rows);
    this.rows = need;
  }

  addBeads(part: Uint8Array): void {
    const need = this.beads + part.byteLength / BEAD_BYTES;
    if (need * BEAD_BYTES > this.records.byteLength) this.reserve(0, Math.max(need, Math.ceil((this.records.byteLength / BEAD_BYTES) * 1.6)));
    this.bytes.set(part, this.beads * BEAD_BYTES);
    this.beads = need;
  }

  /** The newest row at or before `t`, or 0. */
  private find(t: number): number {
    const T = this.columns.t, n = this.rows;
    let h = Math.min(this.hint, n - 1);
    for (let k = 0; k < 4 && h < n; k++, h++) if (T[h] <= t && (h + 1 >= n || T[h + 1] > t)) return (this.hint = h);
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (T[mid] <= t) lo = mid; else hi = mid - 1; }
    return (this.hint = lo);
  }

  sample(t: number): LiveState {
    const S = this.out, H = this.header;
    if (this.empty) return S;
    t = Math.min(this.newest, Math.max(0, t));
    S.t = t;
    const C = this.columns, a = this.find(t), b = Math.min(a + 1, this.rows - 1), gap = C.t[b] - C.t[a];
    const u = gap > 0 ? Math.min(1, Math.max(0, (t - C.t[a]) / gap)) : 0, mix = (c: ArrayLike<number>) => c[a] + (c[b] - c[a]) * u;
    const x = mix(C.x), y = mix(C.y), z = mix(C.z), e = mix(C.extruder);
    S.xyz[0] = x; S.xyz[1] = y; S.xyz[2] = z; S.gantry.fill(z);
    for (let k = 0; k < H.motors.length; k++) { const r = H.radians_per_mm[k]; S.motors[H.motors[k]] = r[0] * x + r[1] * y + r[2] * z + r[3] * e; }

    let k = C.beads_done[a], laying = false;
    for (; k < this.beads; k++) { const s = this.span(k, a); if (t < s.end) { laying = t >= s.begin; break; } }
    S.beads = k; S.laying = laying ? this.record(k) : null;
    // The plastic is as hot as the nozzle, and that's exactly what was asked for.
    const near = Math.min(S.beads, this.beads - 1);
    if (S.beads > 0 && near >= 0) S.temps.extruder = S.targets.extruder = this.shorts[near * 16 + 14] / 10; else { delete S.temps.extruder; delete S.targets.extruder; }

    const P = this.print, stop = H.stopped;
    P.progress = H.made?.gcode.bytes ? Math.min(1, C.file[a] / H.made.gcode.bytes) : 0;
    const cut = this.broken !== null && t >= this.newest;
    P.state = (stop && t >= stop.t) || cut ? 'error' : H.done && t >= this.newest ? 'complete' : 'printing';
    const skip = (H.skipped ?? []).find((s) => t >= s.from && t < s.to);
    P.stage = skip ? skip.what[0].toUpperCase() + skip.what.slice(1) : '';
    P.message = cut ? this.broken! : P.state === 'error' ? stop!.text : skip?.text ?? '';
    S.tools = (H.tools ?? {}) as Record<string, Tool>;
    return S;
  }

  /** When bead `k` begins and ends, with row `a` somewhere near. The file has only finished beads, counted
   * at its rows, so follow the nozzle's path: from where it last joins the bead's own line, to where it
   * reaches the end or turns off. It doesn't depend on the moment that's shown, so a bead can't come and go. */
  private span(k: number, a: number): { begin: number; end: number } {
    const S = this.spans[k & 15], C = this.columns, F = this.floats, o = k * 8;
    if (S.bead === k) return S;
    // From where the bead two before it was done: the one before may have ended early in its last row.
    let i = a;
    if (C.beads_done[i] >= k - 1) while (i > 0 && a - i < LOOK && C.beads_done[i - 1] >= k - 1) i--; else while (i + 1 < this.rows && C.beads_done[i] < k - 1) i++;
    if (i > 0) i--;
    const x0 = F[o], y0 = F[o + 1], z0 = F[o + 2], long = Math.hypot(F[o + 3] - x0, F[o + 4] - y0), dx = long && (F[o + 3] - x0) / long, dy = long && (F[o + 4] - y0) / long;
    const wide = Math.max(0.15, (this.shorts[k * 16 + 12] / 1000) * 0.75), least = Math.min(LEAST, long / 4), near = Math.min(wide, long * 0.3), first = i;
    let begin = NaN, end = Infinity, low = Infinity, best = -1, before = 0, side = 0, was = false;
    for (const stop = Math.min(this.rows, first + LOOK); i < stop; i++) {
      const px = C.x[i] - x0, py = C.y[i] - y0, go = px * dx + py * dy, off = px * dy - py * dx, high = Math.abs(C.z[i] - z0) > 0.05;
      const t = C.t[i], ago = i === first ? 0 : t - C.t[i - 1], last = C.beads_done[i] > k, on = long > 1e-3 && !high && go >= least && Math.abs(off) <= wide;
      /** When, since the row before, the nozzle was `g` along the bead; and how far off its line then. */
      const when = (g: number) => t - (ago * (go - g)) / (go - before), beside = (g: number) => Math.abs(off + ((side - off) * (go - g)) / (go - before));
      if (best >= 0 && !(on && go >= best) && !(before < long && go >= long)) break;   // it turned off after reaching the end
      const starts = !was && ago > 0 && before < least && go > least && !high && beside(least) <= wide;
      if (starts) { begin = when(least); low = least; }
      else if (on && !was) { begin = Math.abs(side) > wide ? t - ago * (1 - (Math.abs(side) - wide) / (Math.abs(side) - Math.abs(off))) : t; low = go; }
      if (long > 1e-3 && ago > 0 && before < long && go >= long && !high && low <= long * 0.5 && beside(long) <= wide) { end = when(long); break; }
      if (on) {
        low = Math.min(low, go);
        // Not if it only came by here on the way to the start.
        if (go >= long - near && low <= long * 0.5) { best = go; end = t; }
      } else if (last) { end = t; break; } else { begin = NaN; low = Infinity; }
      was = on; before = go; side = off;
      if (last) { end = Math.min(end, t); break; }
    }
    S.begin = begin >= 0 ? begin : Infinity; S.end = end;
    if (i < this.rows) S.bead = k;   // else the rest of it is still to come
    return S;
  }

  private record(k: number): Laying {
    const L = this.laid, F = this.floats, U = this.shorts, s = k * 16;
    L[0] = F[k * 8]; L[1] = F[k * 8 + 1]; L[2] = F[k * 8 + 2]; L[3] = U[s + 12]; L[4] = U[s + 13]; L[5] = U[s + 14];
    L[6] = this.bytes[k * BEAD_BYTES + 30]; L[7] = this.bytes[k * BEAD_BYTES + 31];
    return L;
  }
}
