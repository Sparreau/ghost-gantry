// A print worked out ahead of time, shown as if it came from a live printer.
import type { BeadListener } from '../live/bead-feed.ts';
import type { LiveState } from '../live/history.ts';
import { Playback } from '../live/playback.ts';
import { BEAD_BYTES, type Hello, type Tool } from '../live/protocol.ts';
import type { LinkStatus, PrintSource } from '../live/source.ts';
import { Unreadable, type Layer, type Made, type Problem, type QuickHeader, type Skipped } from './format.ts';
import { Reader, Replaced } from './reader.ts';
import { Timeline } from './timeline.ts';

/** Rows and beads fetched at a time: about 4.7 and 2 MB, a few milliseconds of work each. */
const ROWS = 1 << 17, BEADS = 1 << 16;
/** Seconds between looks at one that's being made. */
const POLL = 0.4;

/** What to tell the user about it. */
export interface QuickInfo {
  printer: string;
  name: string;
  /** The G-code file it's of. */
  file: string;
  made: Made | null;
  /** While it's still being made: how far it is, 0 to 1, and seconds of work so far. `quiet`: seconds
   * since it last got further. */
  making: { share: number; seconds: number; quiet: number } | null;
  /** How much of what there is has been read, 0 to 1. */
  loaded: number;
  /** How long the print takes, as far as that's known. */
  seconds: number;
  beads: number;
  layers: readonly Layer[];
  /** Stretches that weren't tested, and problems on the way, each with its time and a sentence. */
  skipped: readonly Skipped[];
  problems: readonly Problem[];
  /** The problem that ends the print early, if one does. */
  stopped: Problem | null;
  /** Sentences on what a quick look can't show. */
  notes: readonly string[];
  /** Sentences on why it's out of date, such as "Made from an older config." Empty if it isn't. */
  older: readonly string[];
}

/** Something to mark on the time slider, from 0 to 1. */
export interface Mark { from: number; to: number; what: string; text: string }

export interface QuickLookOptions extends Partial<BeadListener> {
  /** The printer's folder in printers/. */
  printer: string;
  /** Which one: a `name` from the printer's index. It may still be in the making. */
  name: string;
  /** Where to stand at first. Default: at the end, with the whole print there. */
  start?: 'end' | 'beginning';
  /** Default /local/quicklook. */
  folder?: string;
  /** Default /quicklook, the server's side of starter.ts. */
  service?: string;
  onStatus?(status: LinkStatus): void;
  onHello?(hello: Hello, restarted: boolean): void;
  onTool?(tool: number, now: Tool | null): void;
  onMix?(tool: number, color: string): void;
  /** Anything in `info` changed. */
  onInfo?(info: QuickInfo): void;
  /** It can't be shown, or it failed while it was being made. The sentence says why. */
  onError?(message: string): void;
  now?: () => number;
}

export class QuickLook implements PrintSource {
  readonly playback: Playback;
  history: Timeline | null = null;
  hello: Hello | null = null;
  status: LinkStatus = 'offline';
  /** For showing how it went: parts and bytes read, seconds until all was there, times started over. */
  readonly stats = { parts: 0, bytes: 0, seconds: 0, restarts: 0 };
  info: QuickInfo;

  private readonly options: QuickLookOptions;
  private readonly now: () => number;
  private readonly told = new Map<string, string>();
  private readonly mixed = new Map<string, string>();
  private stop: AbortController | null = null;

  constructor(options: QuickLookOptions) {
    this.options = options;
    this.now = options.now ?? (() => performance.now() / 1000);
    this.playback = new Playback(() => this.history, true);
    this.info = { printer: options.printer, name: options.name, file: options.name, made: null, making: null, loaded: 0, seconds: 0, beads: 0, layers: [], skipped: [], problems: [], stopped: null, notes: [], older: [] };
    if (options.start === 'beginning') { this.playback.mode = 'replay'; this.playback.playing = false; }
  }

  connect(): void {
    if (this.stop) return;
    const stop = (this.stop = new AbortController());
    this.setStatus('connecting');
    void this.run(stop.signal).catch((e) => {
      if (stop.signal.aborted) return;
      this.stop = null; this.setStatus('offline');
      this.options.onError?.(e instanceof Error ? e.message : String(e));
    });
  }

  close(): void { this.stop?.abort(); this.stop = null; this.setStatus('offline'); }

  sample(now = this.now()): LiveState | null {
    const t = this.playback.advance(now);
    return this.history && !this.history.empty ? this.history.sample(t) : null;
  }

  beadsToShow(state: LiveState): number { return Math.min(state.beads, this.history?.beads ?? 0); }

  /** The layer being printed at a moment, from 1, or null before the first. */
  layerAt(t: number): { n: number; of: number; z: number } | null {
    const L = this.info.layers;
    if (!L.length || t < L[0].t) return null;
    let lo = 0, hi = L.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (L[mid].t <= t) lo = mid; else hi = mid - 1; }
    return { n: lo + 1, of: L.length, z: L[lo].z };
  }

  /** Skipped stretches and problems, for the time slider. `what` is `problem`, `stopped`, or as in the file. */
  marks(): Mark[] {
    const h = this.history, span = h ? h.newest - h.oldest : 0;
    if (!h || span <= 0) return [];
    const at = (t: number) => Math.min(1, Math.max(0, (t - h.oldest) / span)), end = this.info.stopped;
    return [
      ...this.info.skipped.map((s) => ({ from: at(s.from), to: at(s.to), what: s.what, text: s.text })),
      ...this.info.problems.map((p) => ({ from: at(p.t), to: at(p.t), what: end && p.t === end.t && p.text === end.text ? 'stopped' : 'problem', text: p.text })),
    ];
  }

  private setStatus(s: LinkStatus): void { if (s !== this.status) { this.status = s; this.options.onStatus?.(s); } }
  private tell(changes: Partial<QuickInfo>): void { this.info = { ...this.info, ...changes }; this.options.onInfo?.(this.info); }

  /** Forgets everything read: what was there has been made again. */
  private startOver(): void {
    if (this.history) { this.stats.restarts++; this.options.onClear?.(0); }
    this.history = null;
  }

  private async run(signal: AbortSignal): Promise<void> {
    const { printer, name } = this.options, began = this.now();
    const reader = new Reader(`${this.options.folder ?? '/local/quicklook'}/${encodeURIComponent(printer)}`, signal);
    for (let tries = 0, moved = this.now(), share = -1; ; ) {
      try {
        const index = await reader.index();
        if (index?.making === name) {
          // Read what there is so far, again and again until it's finished.
          const h = await reader.progress(name);
          if (h) {
            const p = h.progress ?? { share: 0, seconds: 0 };
            if (p.share !== share) { share = p.share; moved = this.now(); }
            this.use(h); this.tell({ making: { ...p, quiet: this.now() - moved } });
            await this.read(reader, `${name}.part`, h);
          } else if (this.status !== 'live') this.tell({ making: { share: 0, seconds: 0, quiet: this.now() - moved } });
          await this.pause(POLL, signal); tries = 0; continue;
        }
        const found = index?.results.find((r) => r.name === name);
        if (index?.failed?.name === name && (this.info.making || !found)) { if (this.history) this.history.broken = index.failed.text; this.tell({ making: null }); throw new Failed(index.failed.text); }
        if (!found) throw new Failed(`There\u2019s no quick look called ${name} for SIM ${printer}.`);
        const h = await reader.header(found.file);
        this.use(h); this.tell({ making: null });
        void this.askOlder(signal);
        await this.read(reader, found.file, h);
        this.stats.seconds = this.now() - began; this.stats.bytes = reader.bytes;
        return;
      } catch (e) {
        if (signal.aborted || e instanceof Failed || e instanceof Unreadable) throw e;
        // Anything can be replaced or removed between two requests, and the server may be starting again.
        if (e instanceof Replaced && this.history && !this.info.making) this.startOver();
        if (++tries > 8) throw e;
        await this.pause(0.15 * tries, signal);
      }
    }
  }

  private pause(seconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', off); done(); }, seconds * 1000);
      const off = () => { clearTimeout(timer); fail(new Error('closed')); };
      signal.addEventListener('abort', off, { once: true });
    });
  }

  /** Takes a header: the first one, or a newer one with more in it. */
  private use(h: QuickHeader): void {
    const rows = h.arrays.find((a) => a.name === 't')!.length, beads = h.arrays.find((a) => a.name === 'beads')!.length;
    if (this.history && (rows < this.history.rows || beads < this.history.beads)) this.startOver();
    const first = !this.history;
    if (this.history) this.history.header = h; else this.history = new Timeline(h);
    if (h.done) this.history.reserve(rows, beads);
    if (first) {
      const again = this.hello !== null;
      this.hello = { ...h, type: 'hello', session: `quick look: ${this.options.printer}/${this.options.name}`, leds: {}, displays: {}, history: 0, controls: [] };
      this.told.clear(); this.mixed.clear();
      this.options.onHello?.(this.hello, again);
    }
    for (const [id, tool] of Object.entries(h.tools ?? {})) { const text = JSON.stringify(tool); if (this.told.get(id) !== text) { this.told.set(id, text); this.options.onTool?.(Number(id), tool); } }
    for (const [id, color] of Object.entries(h.mixes ?? {})) if (this.mixed.get(id) !== color) { this.mixed.set(id, color); this.options.onMix?.(Number(id), color); }
    this.tell({
      file: h.made?.gcode.name ?? this.options.name, made: h.made ?? null, seconds: h.t ?? 0, beads, layers: h.layers ?? [], skipped: h.skipped ?? [], problems: h.problems ?? [], stopped: h.stopped ?? null, notes: h.notes ?? [],
      loaded: rows ? this.history.rows / rows : 1,
    });
    this.setStatus('live');
  }

  /** Reads what the header says is there and isn't here yet, both in the order of the print. */
  private async read(reader: Reader, where: string, h: QuickHeader): Promise<void> {
    const T = this.history!, rows = h.arrays.find((a) => a.name === 't')!.length, beads = h.arrays.find((a) => a.name === 'beads')!.length;
    const r0 = T.rows, b0 = T.beads, parts = Math.ceil(Math.max((rows - r0) / ROWS, (beads - b0) / BEADS));
    for (let i = 1; i <= parts; i++) {
      const part = await reader.stretch(where, h, [T.rows, r0 + Math.floor(((rows - r0) * i) / parts)], [T.beads, b0 + Math.floor(((beads - b0) * i) / parts)]);
      if (T !== this.history) return;
      const first = T.beads, count = part.beads.byteLength / BEAD_BYTES;
      T.addRows(part.rows); T.addBeads(part.beads);
      if (count) this.options.onBeads?.({ plate: 0, first, count, bytes: part.beads });
      this.stats.parts++; this.stats.bytes = reader.bytes;
      this.tell({ loaded: rows ? T.rows / rows : 1 });
    }
  }

  private async askOlder(signal: AbortSignal): Promise<void> {
    try {
      const { printer, name } = this.options;
      const r = await fetch(`${this.options.service ?? '/quicklook'}/older?${new URLSearchParams({ printer, name })}`, { signal, cache: 'no-store' });
      if (r.ok) this.tell({ older: await r.json() as string[] });
    } catch { /* a page without that server can't tell */ }
  }
}

/** It's no use trying again. */
class Failed extends Error {}
