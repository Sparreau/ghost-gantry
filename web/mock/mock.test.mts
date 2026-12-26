import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { LiveClient, readBead, type LiveState, type Tool } from '../src/live/index.ts';
import { Kinematics } from '../src/rig/kinematics.ts';
import { voron24 } from '../src/rig/standin/voron24.ts';
import { DT, MockMachine } from './sim/machine.mts';
import { MockServer, type MockServerOptions } from './server.mts';
import { checkProtocol } from './tools/check-protocol.mts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, f: () => boolean, ms = 8000) {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(10)) if (f()) return;
  assert.fail(`timed out waiting until ${what}`);
}

test('the mock job homes, levels with Tap, heats and prints, within its speed limits', () => {
  const m = new MockMachine();
  const stages: string[] = [];
  let taps = 0, lift = 0, fastest = 0, hardest = 0, last = m.xyz, v0 = [0, 0], lowest = 9;
  for (let i = 0; i < 2e6 && m.layerNumber < 6; i++) {
    m.tick();
    if (m.stage !== stages.at(-1)) stages.push(m.stage);
    const p = m.xyz, v = [(p[0] - last[0]) / DT, (p[1] - last[1]) / DT];
    fastest = Math.max(fastest, Math.hypot(...v)); hardest = Math.max(hardest, Math.hypot(v[0] - v0[0], v[1] - v0[1]) / DT);
    v0 = v; last = p; lowest = Math.min(lowest, p[2]);
    if (m.tap > 1.7 && lift <= 1.7) taps++;
    lift = m.tap;
  }
  console.log(`  ${stages.join(', ')}; ${taps} taps; printing by ${m.t.toFixed(0)} s; ${fastest.toFixed(0)} mm/s; ${hardest.toFixed(0)} mm/s^2 with corners; ${m.beads.length} beads`);
  assert.deepEqual(stages, ['Homing', 'Heating', 'Leveling', 'Heating', 'Purging', 'Printing']);
  assert.ok(taps >= 12 && fastest <= 300.01 && fastest > 295 && lowest > -1e-9);
});

test('the rig agrees with the mock: nozzle height and belts, through leveling and printing', () => {
  const m = new MockMachine(), k = new Kinematics(voron24());
  k.setCorners([[-60, -10], [-60, 400], [390, 400], [390, -10]]);
  let height = 0, belt = 0, start = 0, printing = false;
  for (let i = 0; i < 2e6 && m.layerNumber < 3; i++) {
    m.tick();
    if (i % 25) continue;
    k.update({ motors: Object.fromEntries(k.structure.motors.map((q, j) => [q.id, m.motor(j)])), xyz: m.xyz, gantry: m.gantry, tap: m.tap });
    height = Math.max(height, Math.abs(k.heightError));
    // The page may connect while the gantry is still tilted. The nozzle then hangs to one side of the
    // carriage, so belts and motors line up a little off for good. It must stay far under a tooth.
    if (m.stage === 'Printing' && !printing) { printing = true; start = Math.abs(k.mismatch(k.wheel('a_pulley'))); k.reset(); }
    else if (printing) for (const id of ['a_pulley', 'b_pulley']) belt = Math.max(belt, Math.abs(k.mismatch(k.wheel(id))));
  }
  console.log(`  worst nozzle height difference ${height.toFixed(4)} mm; belt against motor ${belt.toFixed(4)} mm, ${start.toFixed(2)} mm if lined up before leveling`);
  assert.ok(height < 0.03 && belt < 0.001 && start < 0.4);
});

async function serve(options: MockServerOptions = {}) {
  const mock = new MockServer(options);
  const http = createServer();
  mock.attach(http);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  mock.start();
  return { mock, url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}/state`, close: () => { mock.stop(); http.close(); } };
}

/** A page that keeps every bead and fails on the first repeat or hole. */
function page(url: string) {
  const keys: string[] = [], clears: number[] = [], errors: string[] = [];
  let plate = -1;
  const live = new LiveClient({
    url,
    onBeads(b) {
      assert.equal(b.first, keys.length);
      plate = b.plate;
      const v = new DataView(b.bytes.buffer, b.bytes.byteOffset, b.bytes.byteLength);
      for (let i = 0; i < b.count; i++) { const q = readBead(v, i * 32); keys.push([q.x0, q.y0, q.z0, q.x1, q.y1].join()); }
    },
    onClear(p) { clears.push(p); keys.length = 0; },
    onError: (e) => errors.push(e),
  });
  live.connect();
  const agrees = (mock: MockServer) => {
    const f = new Float32Array(5);
    keys.forEach((k, i) => { const b = mock.machine.beads[i]; f.set([b.x0, b.y0, b.z0, b.x1, b.y1]); assert.equal(k, f.join(), `bead ${i}`); });
  };
  return { live, keys, clears, errors, agrees, plate: () => plate };
}

test('ten dropped connections: every bead once and in order, and no hole in the history', { timeout: 60000 }, async () => {
  const s = await serve({ layer: 3, speed: 4 });
  const p = page(s.url);
  try {
    await until('the first beads arrive', () => p.keys.length > 100);
    for (let i = 0; i < 10; i++) {
      await sleep(120 + 60 * (i % 3));
      for (const c of s.mock.clients) c.socket.terminate();
      await until('the page notices', () => p.live.stats.connections === i + 1 || p.live.status !== 'live');
      await until('it reconnects', () => p.live.stats.connections >= i + 2);
    }
    await until('beads catch up', () => p.keys.length > 0 && s.mock.machine.beads.length - p.keys.length < 60);
    p.agrees(s.mock);
    const h = p.live.history!;
    // Look for a hole: sample every 50 ms and compare with a straight line across 40 ms.
    const times: number[] = [];
    for (let t = h.oldest; t < h.newest; t += 0.05) times.push(h.sample(t).t);
    let hole = 0;
    const ring = (h as unknown as { fast: { count: number; time(i: number): number } }).fast;
    for (let i = 1; i < ring.count; i++) hole = Math.max(hole, ring.time(i) - ring.time(i - 1));
    console.log(`  ${p.keys.length} beads after ${p.live.stats.connections} connections; feed ${JSON.stringify(p.live.beads.stats)}; longest gap in history ${(hole * 1000).toFixed(0)} ms, ${p.live.stats.caughtUp} frames filled in`);
    assert.ok(hole < 0.12, `gap of ${hole} s`);
    assert.deepEqual(p.errors, []);
  } finally { p.live.close(); s.close(); }
});

test('a page that opens late gets the whole print', { timeout: 60000 }, async () => {
  const s = await serve({ layer: 30 });
  const p = page(s.url);
  try {
    const total = s.mock.machine.beads.length;
    const t0 = performance.now();
    await until('all beads arrive', () => p.keys.length >= total);
    console.log(`  ${total} beads in ${(performance.now() - t0).toFixed(0)} ms`);
    p.agrees(s.mock);
    await until('there is something to rewind to', () => p.live.history!.newest - p.live.history!.oldest > 50);
  } finally { p.live.close(); s.close(); }
});

test('a restarted simulator starts the page afresh', { timeout: 60000 }, async () => {
  const s = await serve({ layer: 2, speed: 2 });
  const p = page(s.url);
  try {
    await until('beads arrive', () => p.keys.length > 50);
    const before = p.live.hello!.session, had = p.keys.length;
    s.mock.options.layer = 0;
    s.mock.restart();
    await until('the new one says hello', () => p.live.hello!.session !== before);
    assert.equal(p.keys.length, 0, `${had} old beads gone`);
    assert.equal(p.live.playback.mode, 'live');
    await until('its first frame arrives', () => !p.live.history!.empty);
    assert.ok(p.live.history!.newest < 60);
  } finally { p.live.close(); s.close(); }
});

test('a hidden page gets few frames and all beads, then full speed again', { timeout: 60000 }, async () => {
  const s = await serve({ layer: 3 });
  const p = page(s.url);
  try {
    await until('beads arrive', () => p.keys.length > 50);
    // By the printer's own clock: a busy PC slows everything here down, and sends fewer frames than asked for.
    const client = () => [...s.mock.clients][0], newest = () => p.live.history!.newest;
    p.live.setHidden(true); await until('the mock hears it is hidden', () => client().hz < 8);
    const f0 = p.live.stats.frames, t0 = newest(); await until('two seconds pass', () => newest() > t0 + 2, 20000);
    const hidden = (p.live.stats.frames - f0) / (newest() - t0);
    p.live.setHidden(false); await until('the mock hears it is shown', () => client().hz >= 60);
    let frames = p.live.stats.frames, t = newest(), closest = 1;
    await until('frames come 1/60 s apart', () => {
      const n = p.live.stats.frames - frames; if (n > 0) { closest = Math.min(closest, (newest() - t) / n); frames += n; t = newest(); }
      return closest < 0.018;
    });
    console.log(`  ${hidden.toFixed(1)} frames a second hidden, ${(1 / closest).toFixed(0)} shown`);
    assert.ok(hidden < 8);
    await until('it has all beads', () => s.mock.machine.beads.length - p.keys.length < 60); p.agrees(s.mock);
    let last: LiveState | null = null;
    await until('it shows the present again', () => { last = p.live.sample(); return last !== null && p.live.playback.state.behind < 0.15; }, 20000);
    assert.ok(last!.temps.extruder > 200);
  } finally { p.live.close(); s.close(); }
});

test('commands are answered, and refusals give a reason', { timeout: 20000 }, async () => {
  const s = await serve({ layer: 1 });
  const p = page(s.url);
  try {
    await until('it connects', () => p.live.status === 'live' && !p.live.history!.empty);
    await p.live.do('load_filament', { tool: 0, material: 'PETG', color: '#2060d0' });
    await until('the color arrives', () => p.live.history!.sample(1e9).tools[0]?.color === '#2060d0');
    await assert.rejects(p.live.do('clear_bed'), /printing/);
    await assert.rejects(p.live.do('filament_event', { what: 'jam' }), /can't do/);
    await p.live.do('stop');
    await until('it stops', () => p.live.history!.sample(1e9).print.state === 'error');
  } finally { p.live.close(); s.close(); }
});

test('a print that comes loose slides, its first lines stay, and what is laid on it lines up', { timeout: 30000 }, async () => {
  const s = await serve({ layer: 3 }), p = page(s.url);
  try {
    await until('it connects', () => p.live.status === 'live' && p.live.faults.length > 0);
    const H = () => p.live.history!.sample(1e9); assert.equal(H().moved, null);
    await p.live.do('fault', { name: 'print_loose', on: true });
    await until('it has stopped sliding', () => H().moved?.x === 22);
    const M = H().moved!, B = s.mock.machine.beads; assert.equal(M.y, -9); assert.equal(M.turn, 0.35); assert.ok(M.from > 0);
    assert.ok(B.slice(0, M.from).every((b) => b.kind === 7 || b.kind === 8));
    await until('it is laying', () => H().laying !== null);
    const S = H(), L = S.laying!, c = Math.cos(M.turn), k = Math.sin(M.turn), x = c * L[0] - k * L[1] + M.x, y = k * L[0] + c * L[1] + M.y;
    assert.ok(Math.hypot(x - S.xyz[0], y - S.xyz[1]) < 40, 'the unfinished bead starts near the nozzle once the print is where it is');
    await p.live.do('stop'); s.mock.machine.temps.heater_bed = 30; await p.live.do('clear_bed'); await until('the next plate has nothing loose', () => H().moved === null);
  } finally { p.live.close(); s.close(); }
});

test('breaking something shows in the frames, and so do the pace and the drivers', { timeout: 20000 }, async () => {
  const s = await serve({ layer: 1, speed: 0.5 });
  const p = page(s.url);
  try {
    await until('its first frame arrives', () => p.live.status === 'live' && p.live.faults.length > 0 && p.live.history!.sample(1e9).drivers.stepper_x !== undefined);
    assert.equal(p.live.pace, 0.5);
    assert.equal(p.live.history!.sample(1e9).drivers.stepper_x.run, 0.8);
    assert.ok(p.live.faults.every((f) => !f.on));
    await p.live.do('fault', { name: 'clogged_nozzle', on: true });
    await until('it arrives', () => p.live.faults.filter((f) => f.on).map((f) => f.title).join() === 'Clogged nozzle');
    await assert.rejects(p.live.do('fault', { name: 'bad_mood', on: true }), /no fault called/);
  } finally { p.live.close(); s.close(); }
});

test('each tool has its color, told once per change, and it follows the plate', { timeout: 30000 }, async () => {
  const s = await serve({ layer: 19 }), heard: [number, Tool | null][] = [], tools = new Set<number>();
  const live = new LiveClient({
    url: s.url, onTool: (n, t) => heard.push([n, t]),
    onBeads(b) { const v = new DataView(b.bytes.buffer, b.bytes.byteOffset, b.bytes.byteLength); for (let i = 0; i < b.count; i++) tools.add(readBead(v, i * 32).tool); },
  });
  const latest = () => live.history!.sample(1e9);
  live.connect();
  try {
    await until('both colors arrive', () => heard.length === 2 && tools.size === 2);
    assert.deepEqual(heard.map(([n, t]) => [n, t!.color, t!.loaded]), [[0, '#b3202a', true], [1, '#e6e1d6', true]]);
    assert.deepEqual([...tools].sort(), [0, 1]);
    assert.ok(latest().laying === null || latest().laying![6] <= 1);

    // A dropped connection repeats every field, but changes nothing.
    for (const c of s.mock.clients) c.socket.terminate();
    await until('it reconnects', () => live.stats.connections === 2 && live.status === 'live');
    await sleep(300); assert.equal(heard.length, 2);

    // An empty tool stays listed while its beads are on the plate, and goes with them.
    await live.do('unload_filament', { tool: 1 });
    await until('it is empty', () => heard.length === 3); assert.equal(heard[2][0], 1); assert.equal(heard[2][1]!.loaded, false); assert.equal(heard[2][1]!.color, '#e6e1d6');
    await live.do('stop');
    s.mock.machine.temps.heater_bed = 90; await assert.rejects(live.do('clear_bed'), /print sheet is at \d+ °C/);
    s.mock.machine.temps.heater_bed = 40; await live.do('clear_bed');
    await until('the bed is clear', () => heard.length === 4); assert.deepEqual(heard[3], [1, null]);
    assert.deepEqual(Object.keys(latest().tools), ['0']);
  } finally { live.close(); s.close(); }
});

test('swapped parts are told at the start, when they change, and not again after reconnecting', { timeout: 30000 }, async () => {
  const s = await serve({ layer: 1 }), heard: Record<string, string | null>[] = [];
  const live = new LiveClient({ url: s.url, onParts: (p) => heard.push(p) });
  live.connect();
  try {
    await until('it says its parts are the real ones', () => heard.length === 1); assert.deepEqual(heard[0], {});
    await assert.rejects(live.do('swap_part', { slot: 'build', part: 'a4t-g2' }), /A print is running/);
    await live.do('stop');
    await assert.rejects(live.do('swap_part', { slot: 'build', part: 'nothing-like-it' }), /no build called/);
    // Refused hot or with filament in, as by simd.
    Object.assign(s.mock.machine.temps, { extruder: 90, heater_bed: 90 }); await assert.rejects(live.do('swap_part', { slot: 'build', part: 'a4t-g2' }), /nozzle is at \d+ °C/);
    Object.assign(s.mock.machine.temps, { extruder: 30, heater_bed: 30 }); await assert.rejects(live.do('swap_part', { slot: 'build', part: 'a4t-g2' }), /There's filament in the extruder/);
    await live.do('unload_filament', { tool: s.mock.machine.tool });
    const r = await live.do('swap_part', { slot: 'build', part: 'a4t-g2' });
    assert.ok(Array.isArray(r.changed) && Array.isArray(r.notes) && Array.isArray(r.config));
    await until('the swap is told', () => heard.length === 2); assert.equal(heard[1].extruder, 'wristwatch-g2'); assert.equal(heard[1].cover, null);
    await live.do('mock', { what: 'drop' }).catch(() => {});
    await until('it is back', () => live.stats.connections === 2); await sleep(300);
    assert.equal(heard.length, 2);
    s.mock.restart();
    await until('the real parts are back', () => heard.length === 3); assert.deepEqual(heard[2], {});
  } finally { live.close(); s.close(); }
});

test('a restarted simulator starts the colors afresh', { timeout: 30000 }, async () => {
  const s = await serve({ layer: 2 }), heard: string[] = [];
  const live = new LiveClient({ url: s.url, onTool: (n, t) => heard.push(`${n} ${t ? t.color : 'gone'}`) });
  live.connect();
  try {
    await until('both colors arrive', () => heard.length === 2);
    await live.do('load_filament', { tool: 0, material: 'PETG', color: '#2060d0' });
    await until('the new color arrives', () => heard.length === 3);
    s.mock.restart();
    await until('the first colors are back', () => heard.length === 7);
    assert.deepEqual(heard, ['0 #b3202a', '1 #e6e1d6', '0 #2060d0', '0 gone', '1 gone', '0 #b3202a', '1 #e6e1d6']);
  } finally { live.close(); s.close(); }
});

test('the protocol checker passes the mock, and catches a simulator that breaks the rules', async () => {
  const http = createServer(), mock = new MockServer({ layer: 1 });
  mock.attach(http);
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok)); mock.start();
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/state`;
  try {
    const good = await checkProtocol(url, { seconds: 3, structure: voron24(), commands: true });
    for (const [n, v] of Object.entries(good.facts)) console.log(`  ${n}: ${v}`);
    assert.deepEqual(good.problems, []); console.log(`  notes: ${good.notes.join('; ') || 'none'}`);
    // The same mock with its motors turning the wrong way.
    const m = mock.machine as any, motor = m.motor.bind(m);
    m.motor = (i: number) => (i === 0 ? -motor(i) : motor(i));
    const wrong = await checkProtocol(url, { seconds: 2, structure: voron24() });
    assert.ok(wrong.problems.some((p) => p.startsWith('b_pulley')), wrong.problems.join('\n'));
  } finally { mock.stop(); http.closeAllConnections(); http.close(); }
});
