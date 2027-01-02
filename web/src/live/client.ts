// The page's link to the simulator: connects, reconnects, catches up, and keeps the history.
import { BeadFeed, type BeadListener } from './bead-feed.ts';
import { History, type HistoryOptions, type LiveState } from './history.ts';
import { Playback } from './playback.ts';
import type { Simulation, Fault, Frame, Hello, PageMessage, Reply, ServerMessage, Tool } from './protocol.ts';
import type { LinkStatus, PrintSource } from './source.ts';

export interface LiveOptions extends Partial<BeadListener> {
  /** Default ws://127.0.0.1:28200/state. */
  url?: string;
  history?: HistoryOptions;
  /** Status-only pages can leave the full print on the server. */
  skipBeads?: boolean;
  /** Seconds of the past to fetch when first connecting, so there's something to rewind to. Default 60. */
  backfill?: number;
  /** Frames a second while the page is visible. Default 60. */
  hz?: number;
  onStatus?(status: LinkStatus): void;
  /** A simulator introduced itself. `restarted` if it isn't the one from before. */
  onHello?(hello: Hello, restarted: boolean): void;
  /** A tool's material, color or loading changed, or it's new. Null: no longer on this plate. Told
   * as soon as it arrives, even in replay, because beads carry only a tool number. */
  onTool?(tool: number, now: Tool | null): void;
  /** Beads with this tool number, 16 to 255, are a mix of two filaments, of this color. Told once for
   * each, or again if the number means another color on the next plate. */
  onMix?(tool: number, color: string): void;
  /** The slots whose part isn't the real printer's, whenever that changes and at the start. */
  onParts?(parts: Record<string, string | null>): void;
  onError?(message: string): void;
  /** For tests. */
  WebSocket?: typeof WebSocket;
  now?: () => number;
}

export class LiveClient implements PrintSource {
  readonly playback: Playback;
  readonly beads: BeadFeed;
  history: History | null = null;
  hello: Hello | null = null;
  status: LinkStatus = 'offline';
  /** Simulated seconds per real second, as last told. */
  pace = 1;
  /** What each tool number holds now, and what can be broken and is. */
  loaded: Record<string, Tool> = {};
  simulation?: Simulation;
  faults: Fault[] = [];
  /** Connections made, frames and bytes received, and missed frames filled in afterwards. */
  readonly stats = { connections: 0, frames: 0, bytes: 0, caughtUp: 0 };

  private readonly options: LiveOptions;
  private readonly now: () => number;
  private socket: WebSocket | null = null;
  private tries = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wanted = false;
  private hidden = false;
  private nextId = 1;
  /** Frames held back while older ones are on their way. */
  private pending: Frame[] | null = null;
  private pendingSince = 0;
  /** Each tool as last told to `onTool`, as text. */
  private readonly told = new Map<string, string>();
  private readonly mixed = new Map<string, string>();
  /** The swapped parts as last told, or null if nothing was yet. */
  private parts: string | null = null;
  private readonly waiting = new Map<number, { resolve(r: Reply): void; reject(e: Error): void }>();
  private readonly onVisibility = () => this.setHidden(document.visibilityState === 'hidden');

  constructor(options: LiveOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => performance.now() / 1000);
    this.playback = new Playback(() => this.history);
    this.beads = new BeadFeed(
      { onBeads: (b) => options.onBeads?.(b), onClear: (p) => options.onClear?.(p) },
      (from, plate) => this.send(plate === undefined ? { beads_from: from } : { beads_from: from, plate }),
    );
  }

  connect(): void {
    if (this.wanted) return;
    this.wanted = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
      this.hidden = document.visibilityState === 'hidden';
    }
    this.open();
  }

  close(): void {
    this.wanted = false;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.close();
    this.drop('closed');
  }

  /** The state to draw at PC time `now` (seconds, same clock as performance.now() / 1000). Null
   * until the first frame. Call once per drawn frame. */
  sample(now = this.now()): LiveState | null {
    const t = this.playback.advance(now);
    return this.history && !this.history.empty ? this.history.sample(t) : null;
  }

  /** How many beads to draw with `state`: `state.beads`, or none if another plate is in by now. */
  beadsToShow(state: LiveState): number { return state.plate === this.beads.plate ? Math.min(state.beads, this.beads.count) : 0; }

  /** Sends a command, such as do('load_filament', { tool: 0, color: '#d02020' }). Fails with the
   * simulator's own reason if it refuses. */
  do(command: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.send({ ...args, do: command, id } as PageMessage)) { reject(new Error('not connected to the simulator')); return; }
      this.waiting.set(id, { resolve, reject });
    });
  }

  /** A hidden page needs only enough to keep its history going. */
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    this.askRate();
    if (!hidden && this.status === 'offline' && this.wanted) { this.tries = 0; if (this.timer) clearTimeout(this.timer); this.open(); }
  }

  private askRate(): void {
    this.send({ rate: this.hidden ? { hz: 5, track: false } : { hz: this.options.hz ?? 60, track: true } });
  }

  private setStatus(s: LinkStatus): void {
    if (s === this.status) return;
    this.status = s;
    this.options.onStatus?.(s);
  }

  private open(): void {
    this.timer = null;
    const WS = this.options.WebSocket ?? WebSocket;
    this.setStatus('connecting');
    const socket = new WS(this.options.url ?? 'ws://127.0.0.1:28200/state');
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.onmessage = (e: MessageEvent) => {
      if (this.socket !== socket) return;
      try {
        if (typeof e.data === 'string') { this.stats.bytes += e.data.length; this.receive(JSON.parse(e.data) as ServerMessage); }
        else { this.stats.bytes += (e.data as ArrayBuffer).byteLength; this.beads.accept(e.data as ArrayBuffer); }
      } catch (error) {
        this.options.onError?.(error instanceof Error ? error.message : String(error));
      }
    };
    socket.onclose = () => { if (this.socket === socket) this.drop('the connection closed'); };
    socket.onerror = () => { /* onclose follows */ };
  }

  private drop(reason: string): void {
    this.socket = null;
    for (const w of this.waiting.values()) w.reject(new Error(reason));
    this.waiting.clear();
    this.setStatus('offline');
    if (!this.wanted || this.timer) return;
    const wait = Math.min(5000, 250 * 2 ** this.tries++) * (0.8 + Math.random() * 0.4);
    this.timer = setTimeout(() => this.open(), wait);
  }

  private send(m: PageMessage): boolean {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(JSON.stringify(m));
    return true;
  }

  private receive(m: ServerMessage): void {
    switch (m.type) {
      case 'hello': return this.greet(m);
      case 'frame': return this.frame(m);
      case 'history': {
        for (const f of m.frames) if (this.history?.push(f)) this.stats.caughtUp++;
        return this.release();
      }
      case 'reply': {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.ok) w?.resolve(m); else w?.reject(new Error(m.error ?? 'the simulator refused'));
      }
    }
  }

  private greet(hello: Hello): void {
    if (hello.protocol !== 1) this.options.onError?.(`the simulator speaks protocol ${hello.protocol}; this page speaks 1`);
    const again = this.hello?.session === hello.session;
    const restarted = this.hello !== null && !again;
    this.stats.connections++;
    this.tries = 0;
    this.hello = hello;
    if (!again) {
      this.history = new History(hello, this.options.history);
      this.playback.reset();
      this.beads.reset();
      this.tools({}); this.mixed.clear(); this.parts = null; this.simulation = undefined; this.pace = 1; this.faults = [];
    }
    this.setStatus('live');
    this.options.onHello?.(hello, restarted);
    this.askRate();
    // Fill in what was missed. New frames wait until it's here, because the history only grows forward.
    this.release();
    const back = this.options.backfill ?? 60;
    if (hello.history > 0 && (again || back > 0)) {
      this.pending = [];
      this.pendingSince = this.now();
      this.send({ frames_from: again && this.history && !this.history.empty ? this.history.newest : Math.max(0, hello.t - back) });
    }
    if (!this.options.skipBeads) this.beads.resume();
  }

  private tools(now: Record<string, Tool>): void {
    this.loaded = now;
    for (const id of [...this.told.keys()]) if (!now[id]) { this.told.delete(id); this.options.onTool?.(Number(id), null); }
    for (const [id, tool] of Object.entries(now)) {
      const text = JSON.stringify(tool);
      if (this.told.get(id) === text) continue;
      this.told.set(id, text);
      this.options.onTool?.(Number(id), tool);
    }
  }

  private frame(f: Frame): void {
    this.stats.frames++;
    if (f.pace !== undefined) this.pace = f.pace;
    if (f.simulation) {
      this.simulation = f.simulation;
      this.playback.setRate(f.simulation.rate);
    }
    if (f.faults) this.faults = f.faults;
    if (f.parts || this.parts === null) {
      const now = f.parts ?? {}, text = JSON.stringify(now);
      if (this.parts !== text) { this.parts = text; this.options.onParts?.(now); }
    }
    if (f.tools) this.tools(f.tools);
    if (f.mixes) for (const [id, color] of Object.entries(f.mixes)) if (this.mixed.get(id) !== color) { this.mixed.set(id, color); this.options.onMix?.(Number(id), color); }
    if (this.pending) {
      this.pending.push(f);
      // Don't wait for ever for a simulator that has no history to send.
      if (this.now() - this.pendingSince > 2) this.release();
      return;
    }
    this.take(f);
  }

  private take(f: Frame): void {
    if (this.history?.push(f)) this.playback.arrived(f.t, this.now());
  }

  private release(): void {
    const held = this.pending;
    this.pending = null;
    if (held) for (const f of held) this.take(f);
  }
}
