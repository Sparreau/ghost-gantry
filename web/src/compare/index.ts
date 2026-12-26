// Compares the print with the model it was made from.
//
//   const compare = new Compare(beads);                 // the one from createBeads
//   compare.listen((picture) => { ... });               // show `state`; draw again if `picture`
//   ui.append(new ComparePanel(compare).element);       // everything below, ready made: panel.ts
//   await compare.open(file);                           // an STL or 3MF the user picked
//   compare.outlines(gcodeFile);                        // or Klipper's exclude_object.objects
//   compare.view = 'shell';                             // the model, see-through, over the beads
//   compare.view = 'distance';                          // beads colored by how far off they are
//   compare.view = 'off';                               // back to how it was
//   compare.nudge({ x: 0.1 });                          // mm; `turn` in degrees; `scale` 1 = as is
//   compare.tip('x');                                   // over a quarter turn
//   compare.choose({ spot: 1 });                        // another object on the bed, or `model`
//   compare.align();                                    // undo all that: find the best place again
//   compare.close();
//
// The file is read and measured in a worker on this PC. Nothing is uploaded anywhere.
//
// Only the outer surface is compared: outer walls, overhang walls and top surfaces. Beads come back
// from the graphics card a slice at a time, and only the first time; new ones are added as they are
// printed. While the view is off it does nothing at all.
import type { Beads, ColorMode } from '../beads/index.ts';
import { missColor } from '../beads/miss.ts';
import { toward, type Nudge, type Placed, type Report, type Shift } from './engine.ts';
import { checkOutlines, readOutlines, type Outline } from './outlines.ts';
import { Shell } from './shell.ts';
import type { Answers, Ask } from './worker.ts';

export { toward };
export type { Nudge, Placed, Report, Shift };

export type CompareView = 'off' | 'shell' | 'distance';

export interface CompareState {
  /** empty: no file. waiting: nothing on the bed to compare yet. */
  status: 'empty' | 'reading' | 'waiting' | 'measuring' | 'ready' | 'failed';
  /** One line for the user: the result, or what is going on. */
  line: string;
  file: string | null;
  /** The numbers behind the line. */
  report: Report | null;
  /** Things the user should know about the result. */
  notes: string[];
  /** Objects in the file to choose from, and the one in use. */
  models: string[];
  model: number;
  /** Where it was put, which objects are on the bed, and what the user changed. */
  placed: Placed | null;
}

export interface CompareOptions {
  /** This close counts as right, mm. */
  tolerance?: number;
  /** Where the color is strongest, mm. */
  full?: number;
}

export interface LegendStop { mm: number; color: string }

const SLICE = 1 << 17;
const NOTHING: CompareState = {
  status: 'empty', line: 'Open the STL or 3MF this was printed from. The file stays on this PC.',
  file: null, report: null, notes: [], models: [], model: 0, placed: null,
};

export class Compare {
  state: CompareState = NOTHING;
  readonly tolerance: number;
  readonly full: number;
  readonly shell = new Shell();

  private readonly beads: Beads;
  private readonly listeners = new Set<(picture: boolean) => void>();
  private worker: Worker | null = null;
  private asked = 0;
  private readonly waiting = new Map<number, { yes(v: any): void; no(e: Error): void }>();
  private shows: CompareView = 'off';
  private colors: { mode: ColorMode } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private hurry = false;
  /** What's in the worker: beads of this plate, up to here. */
  private plate = -1;
  private sent = 0;
  private objects: Outline[] = [];
  private objectsNew = false;
  /** What to do next, newest wish only. */
  private wish: { align?: { model?: number; spot?: number }; nudge?: Nudge; tips: ('x' | 'y' | 'z')[]; again?: boolean } = { tips: [] };
  private measured = -1;
  private fileNotes: string[] = [];
  /** Goes up with each file, so an old one's answers are dropped. */
  private turn = 0;

  constructor(beads: Beads, { tolerance = 0.1, full = 0.5 }: CompareOptions = {}) {
    this.beads = beads;
    this.tolerance = tolerance;
    this.full = full;
    beads.loose.add(this.shell.object);
  }

  /** Calls back after every change, with true if the scene must be drawn again. Returns a function
   * that stops it. */
  listen(f: (picture: boolean) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** Reads an STL or 3MF and lines it up with the print. Turns the distance view on if none is. */
  async open(file: Blob, name = (file as File).name ?? 'model.stl'): Promise<void> {
    const turn = ++this.turn;
    this.forget();
    this.say({ ...NOTHING, status: 'reading', line: `Reading ${name}...`, file: name });
    try {
      const { models, notes } = await this.ask<'open'>({ do: 'open', file, name });
      if (turn !== this.turn) return;
      this.fileNotes = notes;
      this.wish = { align: {}, tips: [] };
      this.say({ models, notes, status: 'measuring', line: 'Lining it up with the print...' });
      if (this.shows === 'off') this.view = 'distance';
      else this.soon(0);
    } catch (e) {
      if (turn === this.turn) this.say({ ...NOTHING, status: 'failed', line: (e as Error).message, file: name });
    }
  }

  /** Where the slicer put each object: a G-code file, or the list in Klipper's `exclude_object`
   * status. Without it, objects are found from the print itself. */
  async outlines(from: Blob | readonly unknown[] | null): Promise<void> {
    const list = from instanceof Blob ? await readOutlines(from) : checkOutlines(from);
    if (JSON.stringify(list) === JSON.stringify(this.objects)) return;
    this.objects = list;
    this.objectsNew = true;
    this.soon(0);
  }

  get view(): CompareView {
    return this.shows;
  }
  set view(v: CompareView) {
    if (v === this.shows) return;
    this.shows = v;
    this.dress();
    this.changed(true);
    if (v !== 'off') this.soon(0);
    else clearTimeout(this.timer);
  }

  /** Moves the model from where it was put. What isn't given stays as it is. */
  nudge(by: Partial<Nudge>): void {
    if (!this.state.placed) return;
    this.wish.nudge = { ...(this.wish.nudge ?? this.state.placed.nudge), ...by };
    this.soon(0);
  }
  tip(axis: 'x' | 'y' | 'z'): void {
    if (!this.state.placed) return;
    this.wish.tips.push(axis);
    this.soon(0);
  }
  /** Compares with another object on the bed, or uses another model from the file. */
  choose(what: { model?: number; spot?: number }): void {
    this.align({ model: this.state.models.length > 1 ? this.state.model : undefined, spot: this.state.placed?.spot, ...what });
  }
  /** Puts the model where it fits best and forgets what the user moved. */
  align(only: { model?: number; spot?: number } = {}): void {
    if (this.state.status === 'empty' || this.state.status === 'reading') return;
    this.wish = { align: only, tips: [] };
    this.soon(0);
  }

  /** Forgets the file. */
  close(): void {
    this.turn++;
    this.view = 'off';
    this.forget();
    this.state = NOTHING;
    this.changed(true);
  }

  /** The colors of the distance view: a CSS gradient from `from` to `to` mm, where to write numbers
   * along it (0 to 1), and the color of what isn't compared. */
  get legend(): { css: string; from: number; to: number; ticks: { at: number; mm: number }[]; none: string } {
    const { tolerance: t, full: f } = this;
    const end = f * 1.1, at = (mm: number) => (mm + end) / (2 * end);
    const stops: string[] = [];
    const add = (mm: number, look = mm) => stops.push(`${missColor(look, t, f)} ${(at(mm) * 100).toFixed(2)}%`);
    add(-end); add(-f); add(-t, -t - 1e-6); add(-t, 0); add(t, 0); add(t, t + 1e-6); add(f); add(end);
    const ticks = [-f, -(f + t) / 2, -t, t, (f + t) / 2, f].map((mm) => ({ at: at(mm), mm: Math.round(mm * 1000) / 1000 }));
    return { css: `linear-gradient(to right, ${stops.join(', ')})`, from: -end, to: end, ticks, none: missColor(null, t, f) };
  }

  dispose(): void {
    this.close();
    this.worker?.terminate();
    this.worker = null;
    this.shell.dispose();
  }

  // --- behind the scenes ------------------------------------------------------------------------

  private say(s: Partial<CompareState>, picture = false): void {
    this.state = { ...this.state, ...s };
    this.changed(picture);
  }

  private changed(picture: boolean): void {
    for (const f of this.listeners) f(picture);
  }

  private forget(): void {
    this.state = { ...this.state, placed: null, report: null };
    this.shell.shape = null;
    this.beads.setMarks(null);
    this.measured = -1;
    this.wish = { tips: [] };
    this.dress();
  }

  /** Shows what the view asks for, once there's something to show. */
  private dress(): void {
    const has = this.state.placed !== null;
    this.shell.object.visible = this.shows === 'shell' && has;
    const color = this.shows === 'distance' && has;
    if (color && !this.colors) {
      this.colors = { mode: this.beads.colorMode };
      this.beads.colorBy('miss', [this.tolerance, this.full]);
    } else if (!color && this.colors) {
      // Someone may have picked other colors in the meantime: leave those.
      if (this.beads.colorMode === 'miss') this.beads.colorBy(this.colors.mode);
      this.colors = null;
    }
  }

  private soon(ms: number): void {
    if (this.shows === 'off') return;
    if (this.busy) { this.hurry ||= ms === 0; return; }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.work(), ms);
  }

  private async work(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.hurry = false;
    const began = performance.now(), turn = this.turn;
    try {
      if (this.state.models.length) await this.step(turn);
    } catch (e) {
      if (turn === this.turn) {
        const line = (e as Error).message, status = /no outer walls/.test(line) ? 'waiting' : 'failed';
        // Nothing printed yet: try again as beads come. Anything else won't get better by itself.
        if (status === 'failed') this.wish = { tips: [] };
        if (line !== this.state.line) {
          this.say({ status, line, report: null, placed: null }, true);
          this.dress();
        }
      }
    }
    this.busy = false;
    // New beads can wait: spend at most a fifth of the time on them.
    this.soon(this.hurry ? 0 : Math.max(1000, (performance.now() - began) * 4));
  }

  private async step(turn: number): Promise<void> {
    const { beads, wish } = this;
    if (beads.plate !== this.plate || this.objectsNew) {
      const other = beads.plate !== this.plate;
      this.plate = beads.plate;
      this.objectsNew = false;
      this.sent = 0;
      this.measured = -1;
      await this.ask({ do: 'plate', outlines: this.objects });
      wish.align ??= {};
      if (other && this.state.placed) this.say({ placed: null, report: null, status: 'waiting', line: 'Waiting for the first outer walls.' }, true);
      this.dress();
    }
    const plate = this.plate;
    while (this.sent < beads.count) {
      const records = await beads.read(this.sent, SLICE);
      if (beads.plate !== plate || turn !== this.turn) return void (this.hurry = true);
      const n = records.byteLength / 32;
      if (n === 0) break;
      await this.ask({ do: 'beads', records }, [records]);
      this.sent += n;
    }

    let moved = false;
    if (this.wish.align || this.wish.again) {
      const { align, again } = this.wish;
      const a = await this.ask<'align'>({ do: 'align', ...align, again: !align && again });
      if (turn !== this.turn) return;
      // The bed may have been cleared or the user may have wished for something else meanwhile.
      if (this.wish.align === align) this.wish.align = this.wish.again = undefined;
      if (a.shape) this.shell.shape = a.shape;
      this.place(a.placed, a.model);
      moved = true;
    }
    while (this.wish.tips.length) { this.place(await this.ask<'tip'>({ do: 'tip', axis: this.wish.tips.shift()! })); moved = true; }
    if (this.wish.nudge) {
      const nudge = this.wish.nudge;
      this.wish.nudge = undefined;
      this.place(await this.ask<'move'>({ do: 'move', nudge }));
      moved = true;
    }
    if (turn !== this.turn || !this.state.placed) return;
    // Still being dragged: the shell follows at once, the numbers once it rests.
    if (this.wish.nudge || (!moved && this.measured === this.sent)) return;
    const first = this.sent;
    const r = await this.ask<'measure'>({
      do: 'measure', layers: Uint32Array.from(beads.layers.map((l) => l.first)), tolerance: this.tolerance,
    });
    if (turn !== this.turn || beads.plate !== plate) return void (this.hurry = true);
    this.measured = first;
    beads.setMarks(r.marks as Int16Array<ArrayBuffer>, r.from);
    if (r.stale) { this.wish.again = true; this.hurry = true; }
    this.say({ status: 'ready', line: r.line, report: r.report, placed: r.placed, notes: [...this.fileNotes, ...r.report.notes] }, true);
    this.dress();
  }

  private place(placed: Placed, model = this.state.model): void {
    this.shell.pose = placed.pose;
    this.state = { ...this.state, placed, model, status: 'measuring' };
    this.dress();
    this.changed(true);
  }

  private ask<K extends Ask['do']>(ask: Extract<Ask, { do: K }>, move: Transferable[] = []): Promise<Answers[K]> {
    if (!this.worker) {
      const w = (this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'compare' }));
      w.onmessage = (e: MessageEvent<{ id: number; value?: unknown; error?: string }>) => {
        const { id, value, error } = e.data, p = this.waiting.get(id);
        this.waiting.delete(id);
        if (error === undefined) p?.yes(value);
        else p?.no(new Error(error));
      };
      w.onerror = (e) => {
        e.preventDefault();
        for (const p of this.waiting.values()) p.no(new Error('Comparing stopped: this PC may be out of memory. Open the file again.'));
        this.waiting.clear();
        w.terminate();
        this.worker = null;
        this.plate = -1;
      };
    }
    const id = ++this.asked;
    return new Promise((yes, no) => {
      this.waiting.set(id, { yes, no });
      this.worker!.postMessage({ id, ask }, move);
    });
  }
}

