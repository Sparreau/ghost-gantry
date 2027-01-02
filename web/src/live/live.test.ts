import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BeadFeed, type BeadBatch } from './bead-feed.ts';
import { LiveClient } from './client.ts';
import { History } from './history.ts';
import { Playback } from './playback.ts';
import { packBeads, readBead, writeBead, type Frame } from './protocol.ts';

const near = (got: number, want: number, tol: number, what: string) =>
  assert.ok(Math.abs(got - want) <= tol, `${what}: got ${got}, expected ${want} within ${tol}`);

const names = { motors: ['stepper_x', 'extruder'], sensors: ['extruder'], heaters: ['extruder'], fans: ['fan'] };
/** 100 mm/s back and forth in X with 5,000 mm/s^2 at the turns. */
function x(t: number): number {
  const v = 100, a = 5000, ta = v / a, leg = 0.4;
  const n = Math.floor(t / leg), u = t - n * leg, sign = n % 2 ? -1 : 1;
  const start = n % 2 ? v * (leg - ta) : 0;
  const d = u < ta ? (a * u * u) / 2 : u > leg - ta ? v * (leg - ta) - (a * (leg - u) ** 2) / 2 : v * (u - ta / 2);
  return start + sign * d;
}
function frame(t: number, track = false): Frame {
  const at = (q: number): [number, number, number] => [x(q), 50, 0.2];
  const f: Frame = {
    t, motors: { stepper_x: x(t) * 0.157, extruder: t * 3 }, xyz: at(t), gantry: [0.2, 0.2, 0.2, 0.2], tap: 0,
    temps: { extruder: 200 + t }, targets: { extruder: 250 }, fans: { fan: 0.5 }, beads: Math.floor(t * 100), plate: 1,
  };
  if (track) {
    const n = 9, dt = 0.002, q = Array.from({ length: n }, (_, i) => t - (n - 1 - i) * dt);
    f.track = { dt, motors: { stepper_x: q.map((s) => x(s) * 0.157), extruder: q.map((s) => s * 3) }, xyz: q.map(at), gantry: q.map(() => [0.2, 0.2, 0.2, 0.2]), tap: q.map(() => 0) };
  }
  return f;
}
const fill = (h: History, from: number, to: number, track: boolean) => { for (let t = from; t <= to; t += 1 / 60) h.push(frame(t, track)); };

test('positions between frames are right: 0.01 mm with a track, and usable without', () => {
  for (const [track, tol] of [[true, 0.004], [false, 0.12]] as const) {
    const h = new History(names, { seconds: 10 });
    fill(h, 0, 5, track);
    let worst = 0;
    for (let t = 0.1; t < 4.9; t += 0.00037) worst = Math.max(worst, Math.abs(h.sample(t).xyz[0] - x(t)));
    console.log(`  worst error ${worst.toFixed(4)} mm ${track ? 'with' : 'without'} track`);
    assert.ok(worst < tol, `${worst} mm`);
  }
});

test('repeated and older frames are ignored', () => {
  const h = new History(names, { seconds: 10 });
  fill(h, 0, 1, true);
  const n = h.samples;
  assert.equal(h.push(frame(0.5)), false); assert.equal(h.push(frame(h.newest)), false);
  assert.equal(h.samples, n);
});

test('the buffer keeps the last stretch and drops what is older', () => {
  const h = new History(names, { seconds: 4 });
  fill(h, 0, 20, true);
  near(h.newest, 20, 0.02, 'newest'); near(h.oldest, 16, 0.1, 'oldest');
  assert.equal(h.sample(3).t, h.oldest);
  near(h.sample(18.2).temps.extruder, 218.2, 1e-6, 'temperature then');
  const n = h.sample(18.2069).beads; // the frame before is at 18.2 or 18.1833 s
  assert.ok(Number.isInteger(n) && n >= 1818 && n <= 1820, `beads finished by the frame before: ${n}`);
});

test('fan turns add up, so a replay shows the blades where they were', () => {
  const h = new History(names, { seconds: 30 });
  fill(h, 0, 10, false);
  const a = h.sample(4).fanRun.fan, b = h.sample(6).fanRun.fan;
  near(b - a, 1, 1e-6, 'half speed for 2 s');
  near(h.sample(4).fanRun.fan, a, 0, 'same moment, same angle');
});

/** Runs a page at 60 Hz against frames that arrive late by `jitter(i)` seconds. */
function play(jitter: (i: number) => number, seconds: number, pause?: [number, number]) {
  const h = new History(names, { seconds: 60 });
  const p = new Playback(() => h);
  const arrivals: { at: number; t: number }[] = [];
  for (let i = 0; i < seconds * 60; i++) {
    const real = i / 60;
    if (pause && real > pause[0] && real < pause[1]) continue;
    const t = pause && real >= pause[1] ? real - (pause[1] - pause[0]) : real;
    arrivals.push({ at: 1000 + real + 0.003 + jitter(i), t });
  }
  arrivals.sort((q, r) => q.at - r.at);
  const shown: { now: number; t: number; step: number }[] = [];
  let k = 0;
  for (let now = 1000; now < 1000 + seconds; now += 1 / 60) {
    while (k < arrivals.length && arrivals[k].at <= now) { const f = arrivals[k++]; if (h.push(frame(f.t))) p.arrived(f.t, f.at); }
    p.advance(now);
    shown.push({ now, t: p.t, step: p.step });
  }
  return { h, p, shown };
}

test('live playback is steady: never backward, never more than 10% off speed once settled', () => {
  let seed = 1;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const { shown, p } = play(() => random() * 0.02, 20);
  const settled = shown.slice(180);
  const steps = settled.map((s) => s.step * 60);
  console.log(`  speed ${Math.min(...steps).toFixed(3)} to ${Math.max(...steps).toFixed(3)}, ${(p.state.behind * 1000).toFixed(0)} ms behind`);
  assert.ok(Math.min(...steps) > 0.89 && Math.max(...steps) < 1.11);
  assert.ok(p.state.behind < 0.09);
});

test('a pause in simulated time holds the picture, and motion picks up smoothly after it', () => {
  const { shown } = play(() => 0, 12, [4, 7]);
  const during = shown.filter((s) => s.now > 1005 && s.now < 1006.9);
  assert.ok(during.every((s) => s.step === 0), 'still while paused');
  assert.ok(shown.every((s) => s.step >= 0), 'never backward');
  const after = shown.filter((s) => s.now > 1007.5);
  assert.ok(after.every((s) => s.step * 60 > 0.89 && s.step * 60 < 1.11), 'normal speed after');
});

test('a picture drawn after catching up, and before the first live frame, starts the clock right', () => {
  const h = new History(names), p = new Playback(() => h);
  fill(h, 0, 2, false);
  assert.equal(p.advance(100), h.newest, 'shows the newest moment'); assert.equal(p.advance(100.02), h.newest);
  for (let i = 1; i <= 60; i++) { const t = h.newest + 1 / 60, now = 100.02 + i / 60; h.push(frame(t)); p.arrived(t, now); p.advance(now); }
  assert.ok(Math.abs(p.t - h.newest) < 0.2, `shows ${p.t}, newest is ${h.newest}`); assert.ok(p.step > 0);
});

test('pause, slow motion, scrubbing and going back to live', () => {
  const h = new History(names, { seconds: 60 });
  const p = new Playback(() => h);
  let now = 50;
  const run = (seconds: number) => { for (const end = now + seconds; now < end;) { now += 1 / 60; const t = now - 50; if (h.push(frame(t))) p.arrived(t, now); p.advance(now); } };
  run(10);
  assert.equal(p.mode, 'live'); near(p.t, 10, 0.1, 'live time');
  p.pause(); const held = p.t; run(2); assert.equal(p.t, held); assert.equal(p.step, 0);
  p.seek(3); p.setSpeed(0.1); p.play(); run(5); near(p.t, 3.5, 0.01, 'ten times slower');
  p.setSpeed(-1); run(1); near(p.t, 2.5, 0.02, 'backward');
  p.seek(-100); assert.equal(p.t, h.oldest); p.seek(1e9); assert.equal(p.t, h.newest);
  p.seek(5); p.setSpeed(4); run(8); assert.equal(p.mode, 'live', 'catching up returns to live'); near(p.t, now - 50, 0.1, 'live again');
});

function records(from: number, count: number): Uint8Array {
  const b = new Uint8Array(count * 32), v = new DataView(b.buffer);
  for (let i = 0; i < count; i++) writeBead(v, i * 32, { x0: from + i, y0: 0, z0: 0.2, x1: from + i + 1, y1: 0, z1: 0.2, width_um: 450, height_um: 200, temp_c10: 2400, tool: 0, kind: 1 });
  return b;
}
function collector() {
  const got: number[] = [], asks: [number, number | undefined][] = [], clears: number[] = [];
  const feed = new BeadFeed({
    onBeads(b: BeadBatch) {
      assert.equal(b.first, got.length, 'batches join up');
      const v = new DataView(b.bytes.buffer, b.bytes.byteOffset, b.bytes.byteLength);
      for (let i = 0; i < b.count; i++) got.push(readBead(v, i * 32).x0);
    },
    onClear(p) { clears.push(p); got.length = 0; },
  }, (from, plate) => asks.push([from, plate]));
  return { feed, got, asks, clears };
}
const inOrder = (got: number[], n: number) => { assert.equal(got.length, n); got.forEach((q, i) => assert.equal(q, i)); };

test('overlapping, repeated and missing bead messages come out as each bead once', () => {
  const { feed, got, asks } = collector();
  feed.resume();
  feed.accept(packBeads(1, 0, records(0, 10)));
  feed.accept(packBeads(1, 5, records(5, 10))); // half old
  feed.accept(packBeads(1, 0, records(0, 12))); // all old
  inOrder(got, 15);
  feed.accept(packBeads(1, 20, records(20, 5))); // a gap
  feed.accept(packBeads(1, 25, records(25, 5))); // still a gap: asks only once
  assert.deepEqual(asks, [[0, undefined], [15, 1]]);
  feed.accept(packBeads(1, 15, records(15, 15)));
  inOrder(got, 30);
  assert.deepEqual(feed.stats, { overlaps: 2, gaps: 2, stale: 0 });
});

test('clearing the bed starts the list again, and late messages from the old plate are dropped', () => {
  const { feed, got, clears } = collector();
  feed.accept(packBeads(1, 0, records(0, 10)));
  feed.accept(packBeads(2, 0, records(0, 4)));
  feed.accept(packBeads(1, 10, records(10, 4)));
  inOrder(got, 4);
  assert.deepEqual(clears, [2]);
});

test('a damaged bead message is refused', () => {
  const { feed } = collector();
  assert.throws(() => feed.accept(new ArrayBuffer(8)));
  assert.throws(() => feed.accept(packBeads(1, 0, records(0, 3)).slice(0, 80)));
});

test('mixed colors are told once each, and again only when a new plate gives the number another color', () => {
  let socket: any; const heard: [number, string][] = [];
  class Fake { readyState = 1; constructor() { socket = this; } send() {} close() {} }
  const live = new LiveClient({ WebSocket: Fake as never, backfill: 0, onMix: (n, color) => heard.push([n, color]) });
  const say = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const hello = { type: 'hello', protocol: 1, session: 'a', ...names, beads: { plate: 0, count: 0 }, history: 0, t: 0 };
  live.connect(); socket.onopen?.(); say(hello);
  say({ type: 'frame', ...frame(1), mixes: { 16: '#404040' } }); say({ type: 'frame', ...frame(1.1) });
  say({ type: 'frame', ...frame(1.2), mixes: { 16: '#404040', 17: '#444444' } });
  say({ type: 'frame', ...frame(1.3), plate: 1, mixes: { 16: '#a02020' } });
  assert.deepEqual(heard, [[16, '#404040'], [17, '#444444'], [16, '#a02020']]);
  say({ ...hello, session: 'b' }); say({ type: 'frame', ...frame(0.1), mixes: { 16: '#a02020' } });
  assert.equal(heard.length, 4, 'told afresh by another simulator'); live.close();
});

test('a print that comes loose is replayed where it was, sliding smoothly, and is back in place on a clear plate', () => {
  const h = new History(names, { seconds: 10 });
  for (let i = 0; i <= 240; i++) h.push({ ...frame(i / 60), plate: i < 200 ? 1 : 2, ...(i >= 60 && i < 200 ? { moved: { from: 12, x: (i - 60) / 10, y: -0.4, turn: (i - 60) / 1000 } } : {}) });
  assert.equal(h.sample(0.9).moved, null);
  const m = h.sample(2 + 0.5 / 60).moved!; assert.equal(m.from, 12); near(m.x, 6.05, 1e-6, 'x between two frames'); near(m.turn, 0.0605, 1e-6, 'turn'); assert.equal(m.y, -0.4);
  assert.equal(h.sample(0.99).moved, null); assert.equal(h.sample(3.9).moved, null);
  near(h.sample(3.3).moved!.x, 13.8, 1e-6, 'the last place before the plate was cleared');
});

test('a replay shows the tools as they were then, though frames only carry changes', () => {
  const h = new History(names, { seconds: 10 });
  const blue = { material: 'ABS', color: '#2060d0', loaded: true }, white = { material: 'ASA', color: '#ffffff', loaded: true };
  const at: Record<number, Frame['tools']> = { 0: { 0: blue }, 120: { 0: blue, 1: white }, 240: { 0: blue, 1: { ...white, loaded: false } } };
  for (let i = 0; i <= 300; i++) h.push({ ...frame(i / 60), ...(at[i] ? { tools: at[i] } : {}) });
  assert.deepEqual(h.sample(5).tools, at[240]);
  assert.deepEqual(h.sample(3).tools, at[120]);
  assert.deepEqual(h.sample(1.9).tools, at[0]);
  assert.deepEqual(h.sample(5).tools, at[240]);
});

test('live speed changes keep time moving forward and leave replay alone', () => {
  const h = new History(names, { seconds: 60 }), p = new Playback(() => h);
  let t = 0, now = 100;
  function run(rate: number) {
    p.setRate(rate);
    for (let i = 0; i < 120; i++) {
      now += 1 / 60; t += rate / 60;
      h.push(frame(t)); p.arrived(t, now);
      const before = p.t;
      assert.ok(p.advance(now) >= before);
    }
  }
  for (const rate of [1, 4, 16, 2, 1]) {
    run(rate);
    near(p.t, t, 0.55, 'stays near the latest frame');
  }
  p.pause(); const held = p.t;
  run(4); assert.equal(p.t, held);
  p.setSpeed(0.5); p.play(); run(2);
  near(p.t, held + 1, 0.01, 'half-speed replay');
});
