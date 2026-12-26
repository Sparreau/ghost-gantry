// Holds a running simulator to docs/architecture.md, "State for the browser":
//
//   node tools/check-protocol.mts ws://127.0.0.1:28200/state
//
//   --seconds 12        how long to watch
//   --structure file    also check motor angles against positions, using this structure.json
//   --commands          also send a command that doesn't exist, to see it refused
//
// It only reads, apart from --commands. Prints what it saw, then every mismatch, and ends with 1 if
// there are any. "problem" breaks the contract; "note" is allowed, but worth knowing.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { BEAD_BYTES, BEAD_HEADER_BYTES, BEAD_KINDS, BEAD_MAGIC, readBead, type Bead, type Frame, type Hello, type Reply } from '../../src/live/protocol.ts';
import { Kinematics } from '../../src/rig/kinematics.ts';
import { apply } from '../../src/rig/math.ts';
import type { Structure } from '../../src/rig/structure.ts';

export interface Report { facts: Record<string, string>; problems: string[]; notes: string[] }
export interface CheckOptions { seconds?: number; structure?: Structure; commands?: boolean }

const WHOLE = ['temps', 'targets', 'fans', 'leds', 'displays', 'tools', 'print', 'plate'] as const;
/** Belt between a motor and its clamp that may be stretch, mm. Homing against a stop reaches 0.3. More is a mistake. */
const STRETCH = 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

interface Got { at: number; bytes: number; json?: any; beads?: { plate: number; first: number; count: number; view: DataView; raw: number } }
class Link {
  readonly got: Got[] = [];
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  constructor(url: string) {
    this.socket = new WebSocket(url); this.socket.binaryType = 'arraybuffer';
    this.opened = new Promise((ok, bad) => { this.socket.onopen = () => ok(); this.socket.onerror = () => bad(new Error(`can't connect to ${url}`)); });
    this.socket.onmessage = (e) => {
      const at = performance.now() / 1000;
      if (typeof e.data === 'string') { this.got.push({ at, bytes: e.data.length, json: JSON.parse(e.data) }); return; }
      const b = e.data as ArrayBuffer, v = new DataView(b), ok = b.byteLength >= BEAD_HEADER_BYTES && v.getUint32(0, true) === BEAD_MAGIC;
      this.got.push({ at, bytes: b.byteLength, beads: ok ? { plate: v.getUint32(4, true), first: v.getUint32(8, true), count: v.getUint32(12, true), view: v, raw: b.byteLength } : { plate: -1, first: -1, count: -1, view: v, raw: b.byteLength } });
    };
  }
  send(m: unknown): void { this.socket.send(JSON.stringify(m)); }
  async wait(test: (g: Got) => boolean, seconds = 5, from = 0): Promise<Got | undefined> {
    for (const end = performance.now() + seconds * 1000; performance.now() < end; await sleep(5)) { const g = this.got.slice(from).find(test); if (g) return g; }
    return undefined;
  }
  frames(from = 0): Frame[] { return this.got.slice(from).filter((g) => g.json?.type === 'frame').map((g) => g.json); }
}

export async function checkProtocol(url: string, o: CheckOptions = {}): Promise<Report> {
  const seconds = o.seconds ?? 12, facts: Report['facts'] = {}, tally = { problem: new Map<string, { n: number; first: string }>(), note: new Map<string, { n: number; first: string }>() };
  // One line for each kind of trouble, with how often and the first example.
  const add = (kind: 'problem' | 'note') => (what: string, example: unknown = '') => {
    const e = tally[kind].get(what); if (e) e.n++; else tally[kind].set(what, { n: 1, first: typeof example === 'string' ? example : JSON.stringify(example) });
  };
  const bad = add('problem'), note = add('note');

  const a = new Link(url); await a.opened;
  // Before asking for anything: hello, then frames, and no beads.
  await sleep(700);
  const H = a.got[0]?.json as Hello | undefined;
  if (H?.type !== 'hello') { bad('the first message is not hello', a.got[0]?.json ?? 'nothing came'); a.socket.close(); return done(); }
  if (H.protocol !== 1) bad('hello.protocol is not 1', H.protocol);
  for (const k of ['session', 'printer', 'build'] as const) if (typeof H[k] !== 'string' || !H[k]) bad(`hello.${k} is missing`);
  if (!/^SIM /.test(H.printer ?? '')) bad('hello.printer does not start with "SIM "', H.printer);
  if (!H.structure) note('hello.structure is missing, so the page has to guess the model');
  for (const k of ['motors', 'heaters', 'sensors', 'fans', 'controls'] as const) if (!Array.isArray(H[k]) || H[k].some((n) => typeof n !== 'string')) bad(`hello.${k} is not a list of names`, H[k]);
  if (!number(H.t)) bad('hello.t is not a number', H.t);
  if (!number(H.history)) bad('hello.history is not a number', H.history);
  if (!number(H.beads?.plate) || !number(H.beads?.count)) bad('hello.beads lacks plate or count', H.beads);
  if (!same((H as any).units, { length: 'mm', temp: 'C', time: 's' })) bad('hello.units differ', (H as any).units);
  if (H.corners && (H.corners.length !== 4 || H.corners.some((c) => c.length !== 2 || !c.every(number)))) bad('hello.corners is not four points', H.corners);
  if (a.got.some((g) => g.beads)) bad('beads came before they were asked for');
  facts.hello = `${H.printer}, structure ${H.structure}, ${H.motors.length} motors, ${H.fans.length} fans, history ${H.history} s, plate ${H.beads?.plate}, ${H.beads?.count} beads, controls ${H.controls?.join(' ')}`;

  const beadsAsked = a.got.length;
  a.send({ beads_from: 0 }); a.send({ rate: { hz: 60, track: true } });
  await sleep(seconds * 1000);
  const watched = a.got.slice(), F = a.frames();
  if (F.length < 3) { bad('hardly any frames came', `${F.length} in ${seconds} s`); a.socket.close(); return done(); }

  // Frames.
  if (H.controls.includes('swap_part') && !F[0].parts) bad('it can swap parts, but the first frame has no parts');
  if (H.controls.includes('fault') && !F[0].faults?.length) bad('it can break things, but the first frame has no faults');
  for (const f of F) for (const [name, d] of Object.entries(f.drivers ?? {})) if (!H.motors.includes(name) || typeof d.on !== 'boolean' || !(d.run >= 0) || !(d.hold >= 0)) bad('a driver is wrong or has no motor', { [name]: d });
  for (const f of F) if (f.pace !== undefined && !(Number.isFinite(f.pace) && f.pace >= 0)) bad('pace is not a number from 0 up', { t: f.t, pace: f.pace });
  for (const f of F) for (const [slot, part] of Object.entries(f.parts ?? {})) if (part !== null && typeof part !== 'string') bad('a swapped part is neither a name nor null', { [slot]: part });
  for (const k of [...WHOLE, 'beads'] as const) if ((F[0] as any)[k] === undefined) (k === 'tools' || k === 'beads' ? note : bad)(`the first frame has no ${k}`);
  if (!F.some((f) => f.track)) note('frames carry no track');
  const names = (what: string, got: object | undefined, want: string[], all: boolean) => {
    if (!got) return;
    const extra = Object.keys(got).filter((n) => !want.includes(n)), gone = all ? want.filter((n) => !(n in got)) : [];
    if (extra.length) bad(`${what} has names that hello doesn't`, extra); if (gone.length) bad(`${what} lacks names from hello`, gone);
  };
  let last = -Infinity, repeats = 0, resent = 0, could = 0, samples = 0, gapWorst = 0, level = 0, levelAt = '', tapMost = 0, digits = 0;
  const known: Record<string, string> = {}, mixes = new Map<string, string>();
  const S = o.structure, k = S ? new Kinematics(S) : null, pulleys = S ? ['b_pulley', 'a_pulley', 'z0_pulley', 'z1_pulley', 'z2_pulley', 'z3_pulley'].filter((id) => S.wheels.some((w) => w.id === id)) : [];
  if (k && H.corners) k.setCorners(H.corners);
  const miss: Record<string, number> = {};
  let nozzle = { mm: 0, at: '' };
  const angles = (t: number, motors: Record<string, number>, xyz: number[], gantry: number[], tap: number) => {
    if (!k) return;
    k.update({ motors, xyz, gantry, tap } as never);
    const tip = apply(k.body(S!.nozzle.body), S!.nozzle.at), away = Math.hypot(tip[0] - xyz[0], tip[1] - xyz[1], tip[2] - xyz[2]);
    if (away > nozzle.mm) nozzle = { mm: away, at: JSON.stringify({ t, xyz, gantry, tap }) };
    // While the gantry is twisted, before leveling, its stiff corners can't be where the motors say.
    if (Math.max(...gantry) - Math.min(...gantry) > 0.2) return;
    for (const id of pulleys) miss[id] = Math.max(miss[id] ?? 0, Math.abs(k.mismatch(k.wheel(id))));
  };
  for (const [i, f] of F.entries()) {
    if (!number(f.t)) { bad('a frame has no time', f.t); continue; }
    if (f.t < last) bad('time went back', `${last} then ${f.t}`);
    if (f.t === last) { repeats++; continue; }
    digits = Math.max(digits, String(f.t).length);
    names('motors', f.motors, H.motors, true); names('temps', f.temps, H.sensors, i === 0); names('targets', f.targets, H.heaters, i === 0); names('fans', f.fans, H.fans, i === 0);
    names('leds', f.leds, Object.keys(H.leds), i === 0); names('displays', f.displays, Object.keys(H.displays), i === 0);
    if (f.tones && !Object.values(f.tones).every((v) => number(v) && v >= 0)) bad('a beeper has no tone', f.tones);
    if (Object.values(f.motors).some((v) => !number(v))) bad('a motor angle is not a number', f.motors);
    if (f.xyz?.length !== 3 || !f.xyz.every(number)) bad('xyz is not three numbers', f.xyz);
    if (f.gantry?.length !== 4 || !f.gantry.every(number)) bad('gantry is not four numbers', f.gantry);
    if (!number(f.tap) || f.tap < -0.001) bad('tap is not a height above its seat', f.tap); else tapMost = Math.max(tapMost, f.tap);
    for (const [n, v] of Object.entries(f.fans ?? {})) if (!number(v) || v < 0 || v > 1) bad(`fan ${n} is outside 0 to 1`, v);
    for (const what of ['temps', 'targets'] as const) for (const [n, v] of Object.entries(f[what] ?? {})) if (!number(v) || v < -50 || v > 500) bad(`${what} ${n} is no sensible temperature`, v);
    for (const [n, l] of Object.entries(f.leds ?? {})) {
      if (l.length !== H.leds[n]) bad(`leds ${n} has ${l.length} lights, hello says ${H.leds[n]}`);
      if (l.some((c) => c.length !== 4 || c.some((v) => !Number.isInteger(v) || v < 0 || v > 255))) bad(`leds ${n} are not [r, g, b, w], 0-255`, l[0]);
    }
    for (const [n, d] of Object.entries(f.displays ?? {})) {
      if (d.width !== H.displays[n]?.[0] || d.height !== H.displays[n]?.[1]) bad(`display ${n} is not the size hello says`, [d.width, d.height]);
      if (typeof d.on !== 'boolean') bad(`display ${n} doesn't say whether it's on`);
      if (!/^[0-9a-f]*$/i.test(d.pixels) || d.pixels.length !== (d.width * d.height) / 4) bad(`display ${n}: pixels aren't ${(d.width * d.height) / 4} hex digits`, d.pixels?.length);
    }
    if (f.print) {
      if (typeof f.print.state !== 'string') bad('print has no state', f.print);
      if (f.print.progress !== undefined && f.print.progress !== null && !(f.print.progress >= 0 && f.print.progress <= 1)) bad('print.progress is outside 0 to 1', f.print.progress);
    }
    for (const [n, t] of Object.entries(f.tools ?? {})) if (!/^\d+$/.test(n) || typeof t.material !== 'string' || !/^#[0-9a-f]{6}$/i.test(t.color) || typeof t.loaded !== 'boolean') bad('a tool lacks its number, material, color or loaded', { [n]: t });
    if (f.moved) { const M = f.moved; if (![M.from, M.x, M.y, M.turn].every(number) || !Number.isInteger(M.from) || M.from < 0) bad('moved lacks from, x, y or turn', M); else if (f.beads !== undefined && M.from > f.beads) bad('moved starts after the last bead', M); }
    if (f.laying) {
      const l = f.laying;
      if (l.length !== 8 || !l.every(number)) bad('laying is not eight numbers', l);
      else {
        if (l[3] <= 0 || l[4] <= 0) bad('laying has no width or height', l);
        if (!BEAD_KINDS[l[7]]) bad('laying has an unknown kind', l[7]);
        if (Math.abs(l[2] - f.xyz[2]) > 1) bad('laying is over 1 mm above or below the nozzle', { laying: l, xyz: f.xyz });
      }
    }
    for (const n of Object.keys(f.tools ?? {})) if (Number(n) > 15) bad('a tool number is over 15', n);
    for (const [n, color] of Object.entries(f.mixes ?? {})) {
      if (!(Number(n) >= 16 && Number(n) <= 255) || !/^#[0-9a-f]{6}$/i.test(color)) bad('a mix is not a number from 16 to 255 with a color', { [n]: color });
      const was = mixes.get(`${f.plate ?? known.plate} ${n}`); if (was && was !== color) bad('a mix changed its color on the same plate', { [n]: [was, color] });
      mixes.set(`${f.plate ?? known.plate} ${n}`, color);
    }
    // What was sent though it hadn't changed.
    for (const what of [...WHOLE, 'mixes']) if ((f as any)[what] !== undefined) { const text = JSON.stringify((f as any)[what]); if (i) { could++; if (known[what] === text) resent++; } known[what] = text; }
    // With a level gantry the nozzle is at gantry + tap.
    const mean = (f.gantry[0] + f.gantry[1] + f.gantry[2] + f.gantry[3]) / 4, spread = Math.max(...f.gantry) - Math.min(...f.gantry);
    const z = H.corners ? between(H.corners, f.gantry, f.xyz[0], f.xyz[1]) : mean, off = Math.abs(f.xyz[2] - z - f.tap);
    if (off > level) { level = off; levelAt = JSON.stringify({ t: f.t, xyz: f.xyz, gantry: f.gantry, tap: f.tap, spread: +spread.toFixed(4) }); }

    const T = f.track;
    if (T) {
      const n = T.xyz?.length ?? 0;
      samples += n;
      if (!(T.dt > 0)) bad('track.dt is not above 0', T.dt);
      if (T.gantry?.length !== n || T.tap?.length !== n || H.motors.some((m) => T.motors?.[m]?.length !== n)) bad('the lists in track have different lengths', [n, T.gantry?.length, T.tap?.length, ...H.motors.map((m) => T.motors?.[m]?.length)]);
      else if (n) {
        if (!same(T.xyz[n - 1], f.xyz) || !same(T.gantry[n - 1], f.gantry) || T.tap[n - 1] !== f.tap || H.motors.some((m) => T.motors[m][n - 1] !== f.motors[m])) bad("track's last sample is not the frame itself", { track: T.xyz[n - 1], frame: f.xyz });
        const start = f.t - (n - 1) * T.dt;
        if (last > -Infinity) { gapWorst = Math.max(gapWorst, start - last); if (start - last > T.dt * 1.05) bad('track does not reach back to the last frame', `${(1000 * (start - last)).toFixed(2)} ms between them, dt ${1000 * T.dt} ms`); if (start < last - T.dt * 1.05) note('track goes back past the last frame', `${(1000 * (last - start)).toFixed(2)} ms`); }
        for (let j = 0; j < n; j++) angles(f.t - (n - 1 - j) * T.dt, Object.fromEntries(H.motors.map((m) => [m, T.motors[m][j]])), T.xyz[j], T.gantry[j], T.tap[j]);
      } else if (f.t > last) note('a frame has an empty track');
    } else angles(f.t, f.motors, f.xyz, f.gantry, f.tap);
    last = f.t;
  }
  const wall = watched.at(-1)!.at - watched[0].at, span = F.at(-1)!.t - F[0].t;
  facts.frames = `${F.length} in ${wall.toFixed(1)} s (${(F.length / wall).toFixed(1)}/s), ${span.toFixed(2)} s simulated, ${repeats} with the same time, ${(samples / Math.max(1, F.length)).toFixed(1)} samples each, ${(watched.reduce((n, g) => n + g.bytes, 0) / wall / 1000).toFixed(0)} kB/s`;
  facts.unchanged = `${resent} of ${could} optional fields were sent though they hadn't changed`;
  if (could && resent / could > 0.1) note('fields are sent again though nothing changed in them', facts.unchanged);
  if (digits > 14) note('times have more digits than a double can hold exactly', String(F.map((f) => f.t).find((t) => String(t).length === digits)));
  facts.position = `nozzle height against gantry and tap: within ${level.toFixed(4)} mm (${levelAt}); Tap lifted at most ${tapMost.toFixed(3)} mm`;
  if (level > 0.02) bad('xyz z is not the gantry height there plus tap', levelAt);
  if (k) {
    facts.motors = `motor pulleys against the belts' clamps: ${Object.entries(miss).map(([n, v]) => `${n} ${v.toFixed(3)}`).join(', ')} mm`;
    for (const [n, v] of Object.entries(miss)) if (v > STRETCH) bad(`${n}: its motor's angle doesn't follow the position`, `${v.toFixed(3)} mm of belt`);
  }

  // Beads.
  let next = 0, plate = -1, total = 0, messages = 0, late = 0, sent = false; const beads: Bead[] = [], tools = new Set<string>();
  const kinds: Record<string, number> = {};
  for (const [i, g] of watched.entries()) {
    for (const n of Object.keys({ ...g.json?.tools, ...g.json?.mixes })) tools.add(n);
    if (g.json?.type === 'frame' && sent && g.json.beads !== undefined && g.json.plate !== undefined && g.json.plate === plate && g.json.beads > next) { late++; if (late === 1) note('a frame counted beads that had not come yet', { beads: g.json.beads, have: next }); }
    const b = g.beads; if (!b) continue;
    messages++;
    if (b.first < 0) { bad('a binary message does not start with BEAD', b.raw); continue; }
    if (i < beadsAsked) bad('beads came before they were asked for');
    if (b.raw !== BEAD_HEADER_BYTES + b.count * BEAD_BYTES) bad("a bead message's length is not what its count says", { bytes: b.raw, count: b.count });
    if (b.raw > 1_048_576) bad('a bead message is over 1 MB', b.raw);
    if (b.plate !== plate) { if (plate >= 0 && b.plate < plate) bad('the plate number went down', [plate, b.plate]); plate = b.plate; next = 0; }
    if (b.first !== next) bad('beads are missing or repeated', { first: b.first, expected: next });
    next = b.first + b.count; total += b.count; sent = true;
    for (let j = 0; j < b.count; j++) {
      const r = readBead(b.view, BEAD_HEADER_BYTES + j * BEAD_BYTES);
      kinds[BEAD_KINDS[r.kind] ?? `kind ${r.kind}`] = (kinds[BEAD_KINDS[r.kind] ?? `kind ${r.kind}`] ?? 0) + 1;
      if (![r.x0, r.y0, r.z0, r.x1, r.y1, r.z1].every(number)) bad('a bead has a position that is not a number', r);
      if (!r.width_um || !r.height_um) bad('a bead has no width or height', { bead: b.first + j, ...r });
      if (!BEAD_KINDS[r.kind]) bad('a bead has an unknown kind', r.kind);
      if (r.width_um > 5000 || r.height_um > 5000) note('a bead is over 5 mm wide or high', { bead: b.first + j, ...r });
      if (beads.length < 400_000) beads.push(r);
    }
  }
  const used = [...new Set(beads.map((b) => String(b.tool)))].filter((n) => !tools.has(n));
  if (used.length) bad('beads name tools that frames never listed, in tools or mixes', used);
  if (mixes.size) facts.mixes = `${mixes.size} mixed colors`;
  const count = [...F].reverse().find((f) => f.beads !== undefined)?.beads;
  facts.beads = `${total} in ${messages} messages on plate ${plate}; the last frame counts ${count}; ${late} frames counted some before they came; ${JSON.stringify(kinds)}`;
  if (beads.length) {
    const z = beads.map((b) => b.z1), w = beads.map((b) => b.width_um).sort((p, q) => p - q), h = beads.map((b) => b.height_um).sort((p, q) => p - q), l = beads.map((b) => Math.hypot(b.x1 - b.x0, b.y1 - b.y0)).sort((p, q) => p - q), mid = (v: number[]) => v[v.length >> 1];
    facts['bead shapes'] = `width ${w[0]} to ${w.at(-1)}, middle ${mid(w)} um; height ${h[0]} to ${h.at(-1)}, middle ${mid(h)} um; length ${l[0].toFixed(3)} to ${l.at(-1)!.toFixed(2)}, middle ${mid(l).toFixed(3)} mm; z ${z.reduce((p, q) => Math.min(p, q)).toFixed(3)} to ${z.reduce((p, q) => Math.max(p, q)).toFixed(3)} mm`;
    if (l[0] === 0) note('some beads have no length', `${l.filter((v) => v === 0).length} of ${l.length}`);
  } else if (H.beads.count) bad('no beads came though hello counts some', H.beads);
  // The unfinished bead should turn into the next finished one.
  const lay = F.filter((f) => f.laying); facts.laying = `in ${lay.length} of ${F.length} frames`;
  if (!lay.length && F.at(-1)!.beads! > (F[0].beads ?? 0)) note('beads are laid but frames never say what is under the nozzle');
  let unlike = 0, compared = 0; const starts = new Set(beads.slice(-20_000).map((b) => `${b.x0.toFixed(2)} ${b.y0.toFixed(2)}`));
  for (const f of lay.slice(0, -40)) { compared++; if (!starts.has(`${f.laying![0].toFixed(2)} ${f.laying![1].toFixed(2)}`)) { unlike++; if (unlike === 1) facts['first laying without a bead'] = JSON.stringify({ t: f.t, laying: f.laying, xyz: f.xyz, beads: f.beads }); } }
  if (compared) { facts.laying += `; ${compared - unlike} of ${compared} later became a bead that starts there`; if (unlike / compared > 0.1) note('laying often starts where no finished bead does', facts.laying); }

  // Asking again, with an old plate number, starts from 0; from the end, sends nothing old.
  let mark = a.got.length;
  a.send({ beads_from: 5, plate: plate + 1000 });
  if (total) { const g = await a.wait((q) => q.beads?.first === 0, 3, mark); if (!g) bad('asking with another plate number does not start from 0', a.got.slice(mark).filter((q) => q.beads).map((q) => q.beads!.first)); }
  await sleep(300); mark = a.got.length;
  if (total > 20) { a.send({ beads_from: total - 10, plate }); const g = await a.wait((q) => !!q.beads && q.beads.first <= total - 10, 3, mark); if (g?.beads!.first !== total - 10) bad('beads_from does not start where asked', { asked: total - 10, got: g?.beads?.first }); }

  // History.
  const asks = a.got.length, now = a.frames().at(-1)!.t; a.send({ frames_from: F[0].t });
  const h = await a.wait((g) => g.json?.type === 'history', 5, asks);
  if (!h) bad('frames_from was not answered');
  else {
    const L = h.json.frames as Frame[]; facts.history = `${L.length} frames, ${((L.at(-1)?.t ?? 0) - (L[0]?.t ?? 0)).toFixed(2)} s, ${(h.bytes / 1000).toFixed(0)} kB for the last ${(now - F[0].t).toFixed(1)} s`;
    if (!L.length && H.history > 0) bad('history is empty for moments it should have');
    if (L.length) {
      for (const w of WHOLE) if ((L[0] as any)[w] === undefined && w !== 'tools') bad(`history's first frame has no ${w}`);
      if (L.some((f, i) => i && !(f.t > L[i - 1].t))) bad("history's times don't go up");
      if (L[0].t <= F[0].t) note('history starts at the moment asked for, not after it', L[0].t);
      if (L.at(-1)!.t < now - 0.2) bad('history stops well before now', { last: L.at(-1)!.t, now });
      // The same moment must look the same both ways.
      const by = new Map(F.map((f) => [f.t, f])); let met = 0;
      for (const f of L) { const g = by.get(f.t); if (!g) continue; met++; for (const w of ['xyz', 'gantry', 'tap', 'motors', 'beads', 'laying'] as const) if ((f as any)[w] !== undefined && !same(f[w], g[w])) bad(`history's ${w} differs from the live frame's`, { t: f.t, history: f[w], live: g[w] }); }
      facts.history += `, ${met} of them also seen live`;
      const longest = L.reduce((m, f, i) => (i ? Math.max(m, f.t - L[i - 1].t) : 0), 0); facts.history += `, longest gap ${(longest * 1000).toFixed(0)} ms`;
    }
  }
  // Everything it has: motor directions and Tap show over minutes, not seconds.
  if (k && H.history) {
    mark = a.got.length; a.send({ frames_from: 0 });
    const all = (await a.wait((g) => g.json?.type === 'history', 10, mark))?.json.frames as Frame[] | undefined;
    if (all?.length) {
      const lo = [Infinity, Infinity, Infinity], hi = lo.map((v) => -v); let tap = 0, fed = 0, laid = 0;
      for (const n of pulleys) miss[n] = 0;
      all.forEach((f, i) => {
        angles(f.t, f.motors, f.xyz, f.gantry, f.tap); tap = Math.max(tap, f.tap); f.xyz.forEach((v, j) => { lo[j] = Math.min(lo[j], v); hi[j] = Math.max(hi[j], v); });
        if (i && f.laying && all[i - 1].laying) { fed += f.motors.extruder - all[i - 1].motors.extruder; laid++; }
      });
      const span = all.at(-1)!.t - all[0].t;
      facts['whole history'] = `${all.length} frames, ${span.toFixed(0)} s; X ${lo[0].toFixed(1)} to ${hi[0].toFixed(1)}, Y ${lo[1].toFixed(1)} to ${hi[1].toFixed(1)}, Z ${lo[2].toFixed(2)} to ${hi[2].toFixed(2)}, Tap to ${tap.toFixed(2)} mm; pulleys against clamps: ${Object.entries(miss).map(([n, v]) => `${n} ${v.toFixed(3)}`).join(', ')} mm; extruder ${fed.toFixed(1)} rad over ${laid} frames of laying`;
      if (span > H.history * 1.05) note('history goes back further than hello says', span);
      for (const [n, v] of Object.entries(miss)) if (v > STRETCH) bad(`${n}: over the whole history its motor's angle doesn't follow the position`, `${v.toFixed(3)} mm of belt`);
      if (laid > 100 && fed <= 0) bad('the extruder motor turns backward while it lays plastic', facts['whole history']);
    }
  }
  mark = a.got.length; a.send({ frames_from: 1e9 });
  if (k) { facts.nozzle = `the rig puts it within ${nozzle.mm.toFixed(4)} mm of xyz ${nozzle.at}`; if (nozzle.mm > 0.05) bad("the rig's nozzle is not at xyz", nozzle.at); }
  const none = await a.wait((g) => g.json?.type === 'history', 3, mark); if (!none) bad('frames_from in the future was not answered'); else if (none.json.frames?.length) bad('frames_from in the future gave frames', none.json.frames.length);

  // Rate.
  a.send({ rate: { hz: 5, track: false } }); await sleep(400); mark = a.got.length; await sleep(3000);
  const slow = a.frames(mark); facts.slow = `${(slow.length / 3).toFixed(1)} frames a second when asked for 5`;
  if (slow.length < 9 || slow.length > 21) bad('rate 5 is not kept', facts.slow); if (slow.some((f) => f.track)) bad('track is still sent after track: false');

  if (o.commands) {
    mark = a.got.length; a.send({ do: 'no_such_command', id: 4711 });
    const g = await a.wait((q) => q.json?.type === 'reply', 3, mark), r = g?.json as Reply | undefined;
    if (!r) bad('an unknown command gets no reply'); else { facts.refusal = JSON.stringify(r); if (r.id !== 4711 || r.ok !== false || !r.error) bad('an unknown command is not refused with its id and a reason', r); }
  }

  // Connecting again finds the same simulator, and a first frame with everything.
  const b = new Link(url); await b.opened; await b.wait((g) => g.json?.type === 'frame', 3);
  const H2 = b.got[0]?.json as Hello, f2 = b.frames()[0];
  if (H2?.session !== H.session) bad('the session changed without a restart', [H.session, H2?.session]);
  if (f2) for (const w of WHOLE) if ((f2 as any)[w] === undefined && w !== 'tools') bad(`a second connection's first frame has no ${w}`);
  a.socket.close(); b.socket.close();
  return done();

  function done(): Report { const text = (m: typeof tally.note) => [...m].map(([w, e]) => `${w}${e.n > 1 ? ` (${e.n} times)` : ''}${e.first ? `: ${e.first.slice(0, 420)}` : ''}`); return { facts, problems: text(tally.problem), notes: text(tally.note) }; }
}

/** Gantry height at x, y: straight along each side, and straight across between them. */
function between(at: [number, number][], z: ArrayLike<number>, x: number, y: number): number {
  const u = (x - at[0][0]) / (at[2][0] - at[0][0]), v = (y - at[0][1]) / (at[2][1] - at[0][1]);
  return (1 - u) * ((1 - v) * z[0] + v * z[1]) + u * ((1 - v) * z[3] + v * z[2]);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { seconds: { type: 'string' }, structure: { type: 'string' }, commands: { type: 'boolean' } } });
  const r = await checkProtocol(positionals[0] ?? 'ws://127.0.0.1:28200/state', { seconds: values.seconds ? Number(values.seconds) : undefined, commands: values.commands, structure: values.structure ? JSON.parse(readFileSync(values.structure, 'utf8')) : undefined });
  for (const [n, v] of Object.entries(r.facts)) console.log(`${n}: ${v}`);
  for (const p of r.problems) console.log(`problem: ${p}`);
  for (const p of r.notes) console.log(`note: ${p}`);
  console.log(r.problems.length ? `${r.problems.length} problems` : 'no problems');
  process.exit(r.problems.length ? 1 : 0);
}
