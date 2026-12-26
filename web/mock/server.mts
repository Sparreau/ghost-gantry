// The mock simulator: serves docs/architecture.md's port 28200 protocol for a made-up job.
//
//   node server.mts [--port 28200] [--layer 40] [--stage Leveling] [--speed 1]
//
// --layer starts partway through the print, --stage at the start of Heating, Leveling or Printing. --speed runs simulated time faster than real time, or slower, like a PC that can't keep up.
// It answers one extra command, for trying out the page: {"do": "mock", "what": "drop" | "pause" |
// "resume" | "restart"}.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { BEAD_BYTES, packBeads, writeBead, type Frame, type Hello, type Moved, type PageMessage } from '../src/live/protocol.ts';
import { CORNERS, DT, FANS, MOTORS, MockMachine, type MockOptions } from './sim/machine.mts';

export interface MockServerOptions extends MockOptions {
  /** Run ahead to this layer before anyone connects. */
  layer?: number;
  /** The structure to name in hello. Default voron24-330. */
  structure?: string;
  /** Or run ahead to where this stage begins. */
  stage?: string;
  speed?: number;
  /** Seconds of frames that can be sent again. */
  history?: number;
  log?: (text: string) => void;
}

interface Client {
  socket: WebSocket; hz: number; track: boolean; next: number; sent: number;
  plate: number; cursor: number; wantsBeads: boolean;
  last: Record<string, string>;
}

const round = (v: number, k = 1e5) => Math.round(v * k) / k;
const RING = 1000; // 2 s of positions

export class MockServer {
  machine: MockMachine;
  session = '';
  readonly clients = new Set<Client>();
  readonly options: MockServerOptions;
  readonly wss = new WebSocketServer({ noServer: true });
  paused = false;
  private readonly ring = { t: new Float64Array(RING), v: new Float64Array(RING * 15), n: 0 };
  private frames: Frame[] = [];
  private frameDue = 0;
  private real = 0;
  private debt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: MockServerOptions = {}) {
    this.options = options;
    this.machine = new MockMachine(options);
    this.wss.on('connection', (socket) => this.join(socket));
    this.restart();
  }

  /** Takes over `path` on an HTTP server. */
  attach(server: Server, path = '/state') {
    server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://x').pathname !== path) return;
      // A page on another site must not be able to drive the simulator through the browser.
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    });
  }

  start() {
    this.real = performance.now() / 1000;
    this.timer ??= setInterval(() => this.run(), 4);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const c of this.clients) c.socket.terminate();
  }

  /** Starts over, as if the simulator had been closed and opened again. */
  restart() { this.parts = {}; this.loose = null;
    this.session = randomBytes(8).toString('hex');
    this.machine = new MockMachine(this.options);
    this.ring.n = 0; this.frames = []; this.frameDue = 0;
    const target = this.options.layer ?? 0;
    if (target > 0) while (this.machine.layerNumber < target) this.step();
    const { stage } = this.options;
    if (stage) for (let i = 0; i < 900 / DT && this.machine.stage !== stage; i++) this.step();
    for (const c of this.clients) c.socket.close();
  }

  /** Runs simulated time on by this much at once. */
  advance(seconds: number) { for (let i = Math.round(seconds / DT); i > 0; i--) this.step(); }

  private step() {
    const m = this.machine;
    m.tick();
    const L = this.loose;
    if (L && L.plate === m.plate) for (; L.seen < m.beads.length; L.seen++) { const b = m.beads[L.seen]; [b.x0, b.y0] = this.onPrint(b.x0, b.y0); [b.x1, b.y1] = this.onPrint(b.x1, b.y1); }
    const R = this.ring, i = R.n++ % RING, o = i * 15, p = m.xyz, g = m.gantry;
    R.t[i] = m.t;
    R.v[o] = p[0]; R.v[o + 1] = p[1]; R.v[o + 2] = p[2];
    for (let k = 0; k < 4; k++) R.v[o + 3 + k] = g[k];
    R.v[o + 7] = m.tap;
    for (let k = 0; k < 7; k++) R.v[o + 8 + k] = m.motor(k);
    if (m.t >= this.frameDue) {
      this.frameDue = m.t + 1 / 30;
      this.frames.push(this.whole());
      const keep = (this.options.history ?? 120) * 30;
      if (this.frames.length > keep * 1.2) this.frames.splice(0, this.frames.length - keep);
    }
  }

  private run() {
    const now = performance.now() / 1000, passed = now - this.real;
    this.real = now;
    if (!this.paused) {
      // If this program stalls, simulated time waits; it never jumps ahead.
      this.debt += Math.min(passed, 0.1) * (this.options.speed ?? 1);
      while (this.debt >= DT) { this.step(); this.debt -= DT; }
    }
    for (const c of this.clients) this.serve(c);
  }

  private hello(): Hello {
    const m = this.machine;
    return {
      type: 'hello', protocol: 1, session: this.session, printer: 'SIM mock-voron', build: 'mock', structure: this.options.structure ?? 'voron24-330', units: { length: 'mm', temp: 'C', time: 's' },
      t: round(m.t, 1e6), motors: MOTORS, heaters: ['extruder', 'heater_bed'], sensors: ['extruder', 'heater_bed', 'chamber'], fans: FANS, fan_rps: Object.fromEntries(FANS.map((f) => [f, 100])),
      leds: { sb_leds: 3, fysetc_mini12864: 3, caselight: 1 }, displays: { mini12864: [128, 64] }, corners: CORNERS,
      beads: { plate: m.plate, count: m.beads.length }, history: this.options.history ?? 120,
      controls: ['stop', 'load_filament', 'unload_filament', 'change_plate', 'clear_bed', 'device', 'fault', 'swap_part', 'mock'],
      materials: { PLA: 215, PETG: 245, ABS: 255, ASA: 255 },
    };
  }

  private whole(): Frame {
    const m = this.machine, L = m.laying, moved = this.moved, from = L && this.onPrint(L.from[0], L.from[1]);
    return {
      type: 'frame', t: round(m.t, 1e6), motors: Object.fromEntries(MOTORS.map((n, i) => [n, round(m.motor(i))])),
      xyz: m.xyz.map((v) => round(v)) as Frame['xyz'], gantry: m.gantry.map((v) => round(v)) as Frame['gantry'], tap: round(m.tap),
      temps: { extruder: round(m.temps.extruder, 100), heater_bed: round(m.temps.heater_bed, 100), chamber: round(m.temps.chamber, 100) },
      targets: { ...m.targets }, fans: Object.fromEntries(FANS.map((f) => [f, round(m.fans[f], 1000)])), leds: m.leds,
      displays: { mini12864: { width: 128, height: 64, on: true, contrast: 63, pixels: m.picture } },
      tones: { beeper: 0 },
      print: { state: m.state, file: 'twisted-vase', progress: round(m.progress, 1e4), message: m.message, stage: m.stage, layer: m.layerNumber },
      drivers: Object.fromEntries(MOTORS.map((n) => [n, { on: true, run: 0.8, hold: 0.8, microsteps: 32, trouble: null }])), faults: this.faults,
      tools: m.tools, parts: this.parts, pace: this.options.speed ?? 1, beads: m.beads.length, plate: m.plate,
      ...(moved ? { moved } : {}),
      laying: L && from ? [round(from[0]), round(from[1]), round(L.from[2]), Math.round(L.w * 1000), Math.round(L.h * 1000), Math.round(m.temps.extruder * 10), m.tool, L.kind] : null,
    };
  }

  private join(socket: WebSocket) {
    const c: Client = { socket, hz: 60, track: true, next: 0, sent: this.machine.t, plate: 0, cursor: 0, wantsBeads: false, last: {} };
    this.clients.add(c);
    socket.on('close', () => this.clients.delete(c));
    socket.on('error', () => this.clients.delete(c));
    socket.on('message', (data, binary) => {
      if (binary) return;
      try { this.hear(c, JSON.parse(String(data)) as PageMessage); } catch (e) { this.options.log?.(`bad message: ${String(e)}`); }
    });
    socket.send(JSON.stringify(this.hello()));
    this.options.log?.('a page connected');
  }

  private hear(c: Client, m: PageMessage) {
    if ('beads_from' in m) {
      c.wantsBeads = true; c.plate = this.machine.plate;
      c.cursor = m.plate === undefined || m.plate === c.plate ? Math.max(0, Math.min(m.beads_from, this.machine.beads.length)) : 0;
    } else if ('frames_from' in m) {
      c.socket.send(JSON.stringify({ type: 'history', frames: this.frames.filter((f) => f.t > m.frames_from) }));
    } else if ('rate' in m) {
      c.hz = Math.min(60, Math.max(1, m.rate.hz)); c.track = m.rate.track;
    } else if ('do' in m) {
      const args = m as unknown as Record<string, unknown>, answer = m.do === 'swap_part' ? this.swap(args) : this.command(m.do, args, c);
      const more = typeof answer === 'string' ? { ok: false, error: answer } : { ok: true, ...answer };
      if (c.socket.readyState === 1) c.socket.send(JSON.stringify({ type: 'reply', id: m.id, ...more }));
    }
  }

  private parts: Record<string, string | null> = {};
  /** The mock only remembers them: nothing goes wrong. */
  private faults = [{ name: 'loose_belt', title: 'Loose X/Y belts', on: false }, { name: 'clogged_nozzle', title: 'Clogged nozzle', on: false }, { name: 'print_loose', title: 'Print comes off the bed', on: false }];
  /** When the print came loose, its plate and its first bead. It then slides and turns for three seconds. */
  private loose: { since: number; plate: number; from: number; seen: number } | null = null;
  private get moved(): Moved | undefined {
    const L = this.loose, m = this.machine; if (!L || L.plate !== m.plate) return undefined;
    const s = Math.min(1, (m.t - L.since) / 3); return { from: L.from, x: round(22 * s), y: round(-9 * s), turn: round(0.35 * s) };
  }
  /** Where on the print the nozzle is. */
  private onPrint(x: number, y: number): [number, number] {
    const M = this.moved; if (!M) return [x, y];
    const c = Math.cos(M.turn), s = Math.sin(M.turn), u = x - M.x, v = y - M.y; return [c * u + s * v, c * v - s * u];
  }
  /** Whole builds only, from the parts catalog's sample files. The mock prints the same whatever it's made of. */
  private swap(a: Record<string, unknown>): string | Record<string, unknown> {
    if (this.machine.state === 'printing') return 'A print is running. Let it finish or cancel it first.';
    if (a.slot !== 'build' || typeof a.part !== 'string' || !/^[\w-]+$/.test(a.part)) return 'The mock only swaps whole builds.';
    const read = (id: string) => JSON.parse(readFileSync(new URL(`../../tools/catalog/samples/voron-24-${id}.json`, import.meta.url), 'utf8')) as { parts: { id: string; part: string }[]; config: { from: string | null; to: string | null }[] };
    let to; try { to = read(a.part); } catch { return `There's no build called ${a.part}.`; }
    const no = this.hot(); if (no) return no;
    if (this.machine.tools[this.machine.tool]?.loaded) return "There's filament in the extruder. Unload it first.";
    const list = (r: typeof to) => new Map(r.parts.map((p) => [p.id, p.part])), was = list(read('real')), now = list(to);
    this.parts = Object.fromEntries([...new Set([...was.keys(), ...now.keys()])].filter((id) => was.get(id) !== now.get(id)).map((id) => [id, now.get(id) ?? null]));
    const n = Object.keys(this.parts).length;
    return { changed: [n ? `The mock says ${n} slots have other parts.` : 'The mock says every part is the real one.'], notes: ['The mock moves the same whatever it is made of.'], config: to.config.map(({ from, to, ...c }) => ({ ...c, now: from, needs: to })) };
  }

  /** Refuses what nobody would touch, in simd's words and order (core/sim-machine/src/parts.rs, hands.rs). */
  private hot(sheetOnly = false): string | null {
    const { targets, temps } = this.machine;
    if (!sheetOnly) for (const [what, on] of [['hotend', targets.extruder], ['bed', targets.heater_bed]] as const) if (on > 0) return `The ${what} heater is on. Turn it off and let it cool first.`;
    for (const [what, c] of [['nozzle', temps.extruder], ['print sheet', temps.heater_bed]] as const) if (c >= 60 && !(sheetOnly && what === 'nozzle')) return `The ${what} is at ${c.toFixed(0)} °C. Let it cool below 60 °C first.`;
    return null;
  }

  private command(name: string, a: Record<string, unknown>, c: Client): string | null {
    const m = this.machine;
    switch (name) {
      case 'stop': m.stop(); return null;
      case 'clear_bed': if (m.state === 'printing') return 'The printer is printing. Stop it first.'; { const no = this.hot(true); if (no) return no; } m.clearBed(); return null;
      case 'load_filament':
        if (typeof a.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(a.color)) return 'The color should look like #b3202a.';
        m.tools = { ...m.tools, [Number(a.tool ?? 0)]: { material: String(a.material ?? 'ABS'), color: a.color, loaded: true } };
        return null;
      case 'unload_filament': {
        const id = String(a.tool ?? 0), old = m.tools[id];
        if (!old?.loaded) return `Tool ${id} is already empty.`;
        m.tools = { ...m.tools, [id]: { ...old, loaded: false } };
        return null;
      }
      case 'change_plate': return m.state === 'printing' ? 'The printer is printing. Stop it first.' : null;
      case 'fault':
        if (!this.faults.some((f) => f.name === a.name)) return `There is no fault called ${String(a.name)}.`;
        this.faults = this.faults.map((f) => (f.name === a.name ? { ...f, on: a.on === true } : f));
        // Kinds 7 and 8, skirt and purge line, hold on.
        if (a.name === 'print_loose' && a.on === true && this.loose?.plate !== m.plate) { const from = m.beads.findIndex((b) => b.kind !== 7 && b.kind !== 8); if (from >= 0) this.loose = { since: m.t, plate: m.plate, from, seen: m.beads.length }; }
        return null;
      case 'device': if (a.name !== 'mini12864') return `There is no device called ${String(a.name)}.`; m.knob += 1; return null;
      case 'mock':
        if (a.what === 'drop') { c.socket.terminate(); return null; }
        if (a.what === 'pause') { this.paused = true; return null; }
        if (a.what === 'resume') { this.paused = false; return null; }
        if (a.what === 'restart') { this.restart(); return null; }
        return 'The mock knows drop, pause, resume and restart.';
      default: return `The mock can't do "${name}".`;
    }
  }

  private serve(c: Client) {
    const m = this.machine;
    if (c.socket.readyState !== 1) return;
    if (c.wantsBeads) {
      if (c.plate !== m.plate) { c.plate = m.plate; c.cursor = 0; }
      // Big catch-ups go a megabyte at a time, and wait for a slow connection.
      while (c.cursor < m.beads.length && c.socket.bufferedAmount < 8e6) {
        const n = Math.min(32000, m.beads.length - c.cursor), bytes = new Uint8Array(n * BEAD_BYTES), v = new DataView(bytes.buffer);
        for (let i = 0; i < n; i++) {
          const b = m.beads[c.cursor + i];
          writeBead(v, i * BEAD_BYTES, { x0: b.x0, y0: b.y0, z0: b.z0, x1: b.x1, y1: b.y1, z1: b.z1, width_um: Math.round(b.w * 1000), height_um: Math.round(b.h * 1000), temp_c10: Math.round(b.temp * 10), tool: b.tool, kind: b.kind });
        }
        c.socket.send(packBeads(m.plate, c.cursor, bytes));
        c.cursor += n;
      }
    }
    if (m.t < c.next || m.t <= c.sent) return;
    if (c.socket.bufferedAmount > 4e6) return; // it can't keep up: skip frames, never beads
    const f = this.whole();
    for (const k of ['temps', 'targets', 'fans', 'leds', 'displays', 'print', 'tools', 'parts', 'pace', 'faults', 'drivers', 'tones', 'plate'] as const) {
      const s = JSON.stringify(f[k]);
      if (c.last[k] === s) delete f[k]; else c.last[k] = s;
    }
    if (c.track) this.addTrack(f, c.sent);
    c.socket.send(JSON.stringify(f));
    c.sent = m.t;
    c.next = Math.max(c.next + 1 / c.hz, m.t - 1 / c.hz);
  }

  private addTrack(f: Frame, since: number) {
    const R = this.ring, n = Math.min(R.n, RING - 1, 200, Math.round((f.t - since) / DT));
    if (n < 2) return;
    const T = { dt: DT, motors: Object.fromEntries(MOTORS.map((k) => [k, [] as number[]])), xyz: [] as number[][], gantry: [] as number[][], tap: [] as number[] };
    for (let j = n - 1; j >= 0; j--) {
      const o = ((R.n - 1 - j) % RING) * 15, v = R.v;
      T.xyz.push([round(v[o]), round(v[o + 1]), round(v[o + 2])]);
      T.gantry.push([round(v[o + 3]), round(v[o + 4]), round(v[o + 5]), round(v[o + 6])]);
      T.tap.push(round(v[o + 7]));
      MOTORS.forEach((k, i) => T.motors[k].push(round(v[o + 8 + i])));
    }
    f.track = T;
  }
}

if (import.meta.main) {
  const arg = (name: string, d: number) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? d : Number(process.argv[i + 1]); };
  const port = arg('port', 28200), at = process.argv.indexOf('--stage');
  const mock = new MockServer({ layer: arg('layer', 0), stage: at < 0 ? undefined : process.argv[at + 1], speed: arg('speed', 1), log: console.log });
  const http = createServer((_, res) => { res.statusCode = 404; res.end(); });
  mock.attach(http);
  http.listen(port, '127.0.0.1', () => { mock.start(); console.log(`mock simulator: ws://127.0.0.1:${port}/state`); });
}
