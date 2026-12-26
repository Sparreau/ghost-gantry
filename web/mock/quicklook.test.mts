// The quick look module against small files, served by the page's own file server.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { localFiles } from '../server/local-files.ts';
import { readBead } from '../src/live/protocol.ts';
import { QuickLook, Timeline, checkHeader, type QuickLookOptions } from '../src/quicklook/index.ts';
import { arrays, file, header, squares, type Print } from './sim/quick-file.ts';

let root = '', folder = '', server: Server, base = '';
const asked: string[] = [];
let older: unknown = [];
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'gg-quick-')); folder = join(root, 'quicklook', 'voron-24'); mkdirSync(folder, { recursive: true });
  const files = localFiles(root, [join(root, 'quicklook')]);
  server = createServer((req, res) => { asked.push(`${req.url} ${req.headers.range ?? ''}`.trim()); if (req.url!.startsWith('/service/older')) { res.end(JSON.stringify(older)); return; } files(req, res); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });

const save = (name: string, data: string | Uint8Array) => {
  writeFileSync(join(folder, `${name}.tmp`), data);
  // Windows refuses to replace a file while the server or a virus scanner has it open, so try for a while.
  for (let tries = 0; ; tries++) try { renameSync(join(folder, `${name}.tmp`), join(folder, name)); return; } catch (e) { if (tries > 200) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); }
};
const list = (names: string[], making: string | null = null, failed: unknown = null) => save('index.json', JSON.stringify({ results: names.map((name) => ({ name, file: `${name}.dwql` })), making, failed }));
const until = async (what: () => boolean, why: string) => { for (const end = Date.now() + 5000; !what(); ) { if (Date.now() > end) assert.fail(`waited 5 s for ${why}`); await new Promise((r) => setTimeout(r, 10)); } };

/** A quick look with a clock of its own, and everything it said. */
function open(name: string, more: Partial<QuickLookOptions> = {}) {
  const log = { beads: [] as number[], clears: 0, hellos: 0, tools: [] as string[], errors: [] as string[], infos: 0, records: [] as number[] }, clock = { now: 100 };
  const look = new QuickLook({
    printer: 'voron-24', name, folder: `${base}/quicklook`, service: `${base}/service`, now: () => clock.now,
    onBeads: (b) => { assert.equal(b.first, log.beads.reduce((a, c) => a + c, 0), 'beads come in order'); log.beads.push(b.count); const v = new DataView(b.bytes.buffer, b.bytes.byteOffset); for (let i = 0; i < b.count; i++) log.records.push(readBead(v, i * 32).z0); },
    onClear: () => { log.clears++; log.beads = []; log.records = []; }, onHello: () => log.hellos++, onTool: (n, t) => log.tools.push(`${n} ${t?.color}`), onError: (e) => log.errors.push(e), onInfo: () => log.infos++, ...more,
  });
  /** Lets `seconds` pass on screen, in steps of 10 ms. */
  const pass = (seconds: number) => { let s = null; for (let i = 0; i < Math.round(seconds * 100); i++) { clock.now += 0.01; s = look.sample(); } return s!; };
  return { look, log, pass, clock };
}

test('a finished one gives the state of a live printer at any moment', async () => {
  save('squares.dwql', file(squares(3))); list(['squares']); older = ['Made from an older config.'];
  const { look, log, pass } = open('squares');
  look.connect(); await until(() => look.info.loaded === 1 && look.info.older.length > 0, 'the file');
  assert.deepEqual([look.status, log.hellos, log.tools, log.beads, log.errors], ['live', 1, ['0 #c01818'], [12], []]);
  assert.deepEqual(log.records.map((z) => +z.toFixed(3)), [0.2, 0.2, 0.2, 0.2, 0.4, 0.4, 0.4, 0.4, 0.6, 0.6, 0.6, 0.6]);
  assert.deepEqual([look.hello!.structure, look.info.file, look.info.older, look.info.notes, look.info.layers.length], ['voron24-350', 'squares.gcode', ['Made from an older config.'], ['The bed is flat.'], 3]);

  let s = pass(0.01);   // it opens on the finished print
  assert.deepEqual([s.beads, look.beadsToShow(s), s.print.state, s.print.progress, look.playback.playing], [12, 12, 'complete', 1, false]);
  look.playback.seek(4.5); s = pass(0.01);   // halfway along the third side of the first layer
  assert.deepEqual([[...s.xyz].map((v) => +v.toFixed(3)), [...s.gantry].map((v) => +v.toFixed(3)), s.tap], [[110, 120, 0.2], [0.2, 0.2, 0.2, 0.2], 0]);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} isn't ${b}`);
  near(s.motors.stepper_x, 115); near(s.motors.stepper_y, -5); near(s.motors.stepper_z, 0.4); near(s.motors.extruder, 7.5);
  assert.deepEqual([s.beads, s.laying?.map((v) => +v.toFixed(3)), s.temps, s.print.state], [2, [120, 120, 0.2, 420, 200, 2500, 0, 1], { extruder: 250 }, 'printing']);
  assert.deepEqual([look.layerAt(1), look.layerAt(4.5), look.layerAt(7)], [null, { n: 1, of: 3, z: 0.2 }, { n: 2, of: 3, z: 0.4 }]);

  look.playback.seek(1); s = pass(0.01);
  assert.deepEqual([s.beads, s.laying, s.print.message, s.print.stage, s.temps], [0, null, 'Homing. Not tested.', 'Homing', {}]);
  assert.deepEqual(look.marks().map((m) => [m.from, +m.to.toFixed(4), m.what]), [[0, +(2 / look.history!.newest).toFixed(4), 'homing']]);
  look.close(); assert.equal(look.status, 'offline');
});

test('it plays at any speed, stops at the end and starts again from there', async () => {
  save('squares.dwql', file(squares(3))); list(['squares']);
  const { look, pass } = open('squares', { start: 'beginning' }), P = look.playback;
  look.connect(); await until(() => look.info.loaded === 1, 'the file');
  let s = pass(0.5); assert.deepEqual([s.t, P.playing], [0, false], 'it waits at the beginning');
  P.play(); s = pass(1); assert.ok(Math.abs(s.t - 1) < 0.02);
  P.setSpeed(4); s = pass(1); assert.ok(Math.abs(s.t - 5) < 0.06, `${s.t}`); assert.ok(Math.abs(P.step - 0.04) < 1e-9);
  s = pass(5); assert.deepEqual([s.t, P.playing, P.step, s.print.state], [look.history!.newest, false, 0, 'complete']);
  P.play(); s = pass(0.25); assert.ok(Math.abs(s.t - 1) < 0.06, 'from the start, still at 4x');
  P.live(); s = pass(0.01); assert.deepEqual([s.t, P.mode, P.playing, P.speed], [look.history!.newest, 'replay', false, 4]);
  P.setSpeed(-1); P.play(); s = pass(1); assert.ok(Math.abs(s.t - (look.history!.newest - 1)) < 0.02, 'backward from the end');
  // A page that was hidden for a minute drew nothing, and doesn't leap ahead.
  P.setSpeed(1); P.seek(2); P.play(); look.sample(1000); const t = look.sample(1000.01)!.t; look.sample(1060); assert.ok(P.t - t < 0.3);
  look.close();
});

test('beads never vanish or step back as time goes on, and none is skipped', () => {
  const p = squares(4), h = header(p, true), T = new Timeline(h), a = arrays(p), { beads, ...rows } = a;
  T.addRows(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.buffer])) as any); T.addBeads(beads);
  let had = 0, was = -1; const laid = new Set<number>();
  for (let t = 0; t <= h.t; t += 0.003) {
    const s = T.sample(t), now = s.laying ? s.beads : -1;
    assert.ok(s.beads >= had); assert.ok(was < 0 || now === was || s.beads > was, `bead ${was} vanished at ${t}`);
    if (now >= 0) { laid.add(now); assert.ok(Math.hypot(s.xyz[0] - s.laying![0], s.xyz[1] - s.laying![1]) >= 0.04); }
    had = s.beads; was = now;
  }
  assert.deepEqual([had, laid.size], [16, 16]);
});

test('one that stops early says why, and ends there', async () => {
  const p = squares(2), text = 'The print stops here, as Klipper refuses a command: Move out of range', stop = { t: p.header.t! - 0.4, file: 800, text };
  p.header = { ...p.header, stopped: stop, problems: [{ t: 3, file: 100, text: 'The extruder is grinding the filament.' }, stop] };
  save('short.dwql', file(p)); list(['short']);
  const { look, pass } = open('short');
  look.connect(); await until(() => look.info.loaded === 1, 'the file');
  let s = pass(0.01); assert.deepEqual([s.print.state, s.print.message], ['error', text]);
  look.playback.seek(5); s = pass(0.01); assert.deepEqual([s.print.state, s.print.message], ['printing', '']);
  assert.deepEqual(look.marks().map((m) => m.what), ['homing', 'problem', 'stopped']);
  look.close();
});

/** Lays out one that's being made, as far as `layers` of the print. */
function part(name: string, whole: Print, layers: number, share: number) {
  const n = layers * 4, p: Print = { rows: whole.rows.filter((r) => r.beads <= n), beads: whole.beads.slice(0, n), header: { layers: whole.header.layers!.slice(0, layers), progress: { share, seconds: 1 } } };
  mkdirSync(join(folder, `${name}.part`), { recursive: true });
  for (const [k, v] of Object.entries(arrays(p))) writeFileSync(join(folder, `${name}.part`, k), Buffer.concat([v, Buffer.from([1, 2, 3])]));   // it's a little ahead of what it says
  save(`${name}.part/progress.json`, JSON.stringify(header(p, false)));
}

test('one that\u2019s being made grows, then becomes the finished one without a break', async () => {
  const whole = squares(5); list([], 'grows');
  const { look, log, pass } = open('grows');
  look.connect(); await until(() => look.info.making !== null, 'it to be there');
  assert.deepEqual([look.status, look.sample()], ['connecting', null], 'nothing yet');
  part('grows', whole, 1, 0.2); await until(() => look.history?.beads === 4, 'a layer');
  assert.deepEqual([look.info.making!.share, look.status, look.history!.growing], [0.2, 'live', true]);
  let s = pass(0.01); assert.deepEqual([s.beads, s.print.state, look.playback.mode, look.playback.playing], [4, 'printing', 'live', true], 'it follows');
  look.playback.seek(3.5); look.playback.pause(); s = pass(0.01); assert.equal(s.beads, 1);
  part('grows', whole, 3, 0.6); await until(() => look.history?.beads === 12, 'more');
  s = pass(0.01); assert.deepEqual([s.t, s.beads], [3.5, 1], 'the moment that\u2019s shown stays');
  asked.length = 0;
  rmSync(join(folder, 'grows.part'), { recursive: true }); save('grows.dwql', file(whole)); await new Promise((r) => setTimeout(r, 300)); list(['grows']);
  await until(() => look.info.making === null && look.info.loaded === 1, 'the end');
  assert.deepEqual([log.beads.reduce((a, b) => a + b), log.clears, log.hellos, log.errors, look.history!.growing, look.stats.restarts], [20, 0, 1, [], false, 0]);
  const beads = asked.filter((a) => a.startsWith('/quicklook/voron-24/grows.dwql')).length; assert.ok(beads > 1 && beads < 12, 'only the rest was read');
  look.playback.live(); s = pass(0.01); assert.deepEqual([s.beads, s.print.state], [20, 'complete']);
  look.close();
});

test('one that comes to nothing, is unknown or is damaged says so', async () => {
  list([], 'gone'); part('gone', squares(3), 1, 0.3);
  const a = open('gone'); a.look.connect(); await until(() => a.look.history?.beads === 4, 'a layer');
  rmSync(join(folder, 'gone.part'), { recursive: true }); list(['squares'], null, { name: 'gone', text: 'stopped by hand' });
  await until(() => a.log.errors.length > 0, 'the reason'); assert.deepEqual([a.log.errors, a.look.status, a.look.info.making], [['stopped by hand'], 'offline', null]);
  let s = a.pass(0.01); assert.equal(s.beads, 4, 'what there was can still be looked at');
  assert.deepEqual([s.print.state, s.print.message, a.look.history!.growing, a.look.playback.playing], ['error', 'stopped by hand', false, false], 'and it ends there');
  a.look.playback.seek(0.5); assert.equal(a.pass(0.01).print.state, 'printing');

  const b = open('nothing'); b.look.connect(); await until(() => b.log.errors.length > 0, 'an answer'); assert.deepEqual(b.log.errors, ['There\u2019s no quick look called nothing for SIM voron-24.']);

  const damaged = Buffer.from(file(squares(1))); damaged[20] = 0; const huge = Buffer.from(damaged); huge.writeUInt32LE(0xffffffff, 8);
  for (const [data, why] of [['not one of ours, but long enough', /isn\u2019t a quick look/], ['short', /isn\u2019t a quick look/], [damaged, /header is damaged/], [huge, /header is damaged/]] as [string | Uint8Array, RegExp][]) {
    save('bad.dwql', data); list(['bad']); const began = Date.now();
    const c = open('bad'); c.look.connect(); await until(() => c.log.errors.length > 0, 'an answer');
    assert.match(c.log.errors[0], why); assert.equal(c.look.status, 'offline'); assert.ok(Date.now() - began < 1000, 'at once');
  }
  const good = header(squares(1), true), without = (n: string) => ({ ...good, arrays: good.arrays.filter((q) => q.name !== n) });
  assert.throws(() => checkHeader(without('x')), /no "x"/); assert.throws(() => checkHeader({ ...good, protocol: 2 }), /protocol 2/); assert.throws(() => checkHeader({ ...good, radians_per_mm: [] }), /motors/);
  assert.throws(() => checkHeader({ ...good, arrays: good.arrays.map((q) => (q.name === 'y' ? { ...q, length: 1 } : q)) }), /rows/);
});

test('made again while it was being read: it starts over with the new one', async () => {
  save('again.dwql', file(squares(3))); list(['again']);
  let swapped = false;
  const { look, log } = open('again', { onHello: () => { if (!swapped) { swapped = true; save('again.dwql', file(squares(6))); } } });
  look.connect(); await until(() => look.info.loaded === 1 && look.history!.beads === 24, 'the new one').catch((e) => { throw new Error(`${e.message}: ${JSON.stringify([look.info.loaded, look.history?.beads, look.stats, log.errors])}`); });
  assert.deepEqual([log.beads.reduce((a, b) => a + b), log.errors, look.stats.restarts], [24, [], 1]);
  look.close();
});
