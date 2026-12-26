import { test } from 'node:test';
import assert from 'node:assert/strict';
import { History } from '../live/history.ts';
import type { Frame } from '../live/protocol.ts';
import { Listener } from './listen.ts';
import { Synth, type Block } from './synth.ts';

const RATE = 48000, TURN = 2 * Math.PI, NAMES = { motors: ['stepper_x', 'stepper_y', 'stepper_z'], sensors: [], heaters: [], fans: ['fan'] };

const block = (over: Partial<Block> = {}): Block => ({
  seconds: 1 / 60, steps: 1, motors: new Float32Array(1), gains: new Float32Array([1]), fans: new Float32Array(1), tones: new Float32Array(1), rate: 1, clicks: [], ...over,
});
/** Plays blocks as the page does, one for each picture, and returns `seconds` of sound. */
function play(seconds: number, make: (t: number) => Block, synth = new Synth(RATE)): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE)), one = new Float32Array(128); let sent = 0;
  for (let i = 0; i + 128 <= out.length; i += 128) {
    while (sent <= i / RATE) { const b = make(sent); synth.push(b); sent += b.seconds; }
    synth.render(one); out.set(one, i);
  }
  return out;
}
const loud = (d: Float32Array) => Math.sqrt(d.reduce((s, v) => s + v * v, 0) / d.length);
/** How much of `hz` is in the sound. */
function part(d: Float32Array, hz: number): number {
  let a = 0, b = 0, w = 0;
  for (let i = 0; i < d.length; i++) { const h = 0.5 - 0.5 * Math.cos((TURN * i) / d.length), p = (TURN * hz * i) / RATE; a += h * d[i] * Math.cos(p); b += h * d[i] * Math.sin(p); w += h; }
  return (2 * Math.hypot(a, b)) / w;
}
/** The strongest pitch between two, to 0.05%. */
function pitch(d: Float32Array, from: number, to: number): number {
  let best = from, most = -1;
  for (let f = from; f < to; f += Math.max(0.5, f * 0.002)) { const p = part(d, f); if (p > most) { most = p; best = f; } }
  for (let f = best * 0.996; f < best * 1.004; f += best * 0.0005) { const p = part(d, f); if (p > most) { most = p; best = f; } }
  return best;
}
const late = (d: Float32Array, s = 0.5) => d.subarray(d.length - Math.round(s * RATE));

/** A printer whose belts move at `v(t)` mm/s, seen at 60 pictures a second. */
function printer(seconds: number, v: (t: number) => number, more: Partial<Frame> = {}) {
  const h = new History(NAMES); let x = 0; const per = TURN / 40;   // 40 mm of belt a turn
  for (let k = 0; k <= seconds * 60; k++) {
    const t = k / 60, dt = 1 / 480, at: number[] = [];
    for (let i = 0; i < 8; i++) { if (k) x += v(t - (7 - i) * dt) * dt; at.push(x * per); }
    const flat = at.map(() => 0);
    h.push({ t, motors: { stepper_x: at[7], stepper_y: at[7], stepper_z: 0 }, xyz: [0, 0, 0], gantry: [0, 0, 0, 0], tap: 0, fans: { fan: 0 }, tones: {},
      track: { dt, motors: { stepper_x: at, stepper_y: at, stepper_z: flat }, xyz: at.map(() => [0, 0, 0]), gantry: at.map(() => [0, 0, 0, 0]), tap: flat }, ...more } as Frame);
  }
  return h;
}
function hear(h: History, seconds: number, rate = 1, synth = new Synth(RATE)): Float32Array {
  const l = new Listener(), step = rate / 60; let t = h.oldest;
  return play(seconds, () => { t += step; return l.block(h, h.sample(t), { fan: 100 }, step, 1 / 60, rate); }, synth);
}

test('a motor hums at 1.25 Hz for each mm/s of belt', () => {
  for (const speed of [80, 200, 350]) {
    const got = pitch(late(hear(printer(2, () => speed), 1.5)), speed * 0.6, speed * 1.9);
    console.log(`  ${speed} mm/s: ${got.toFixed(1)} Hz, should be ${speed * 1.25}`);
    assert.ok(Math.abs(got / (speed * 1.25) - 1) < 0.01);
  }
});

test('slow motion is lower by as much, and backward sounds the same', () => {
  const h = printer(3, () => 400);
  assert.ok(Math.abs(pitch(late(hear(h, 1.5, 0.5)), 150, 400) / 250 - 1) < 0.01);
  const l = new Listener(); let t = h.newest;
  const back = play(1.5, () => { t -= 1 / 60; return l.block(h, h.sample(t), {}, -1 / 60, 1 / 60, -1); });
  assert.ok(Math.abs(pitch(late(back), 300, 700) / 500 - 1) < 0.01);
});

test('standing still, paused or stopped is silent, and soon', () => {
  assert.ok(loud(late(hear(printer(2, () => 0), 1.5))) < 1e-5);
  const d = hear(printer(2, (t) => (t < 1 ? 200 : 0)), 1.5);
  let end = d.length; while (end && Math.abs(d[end - 1]) < 1e-4) end--;
  console.log(`  a motor that stops at 1 s is heard until ${(end / RATE).toFixed(3)} s`);
  assert.ok(end / RATE > 0.95 && end / RATE < 1.1);
  const synth = new Synth(RATE), some = new Float32Array(RATE / 10);
  for (let i = 0; i < 6; i++) synth.push(block({ motors: new Float32Array([5]) }));
  synth.render(some); assert.ok(loud(some) > 0.01);
  synth.clear(); synth.render(some); assert.ok(loud(some.subarray(480)) < 1e-6, 'silent 10 ms after it was cleared');
  const paused = hear(printer(1, () => 200), 0.5, 0); assert.ok(loud(late(paused, 0.3)) < 1e-6);
});

test('fans, beepers and the probe are heard', () => {
  const beep = late(play(1, () => block({ tones: new Float32Array([2000]) })));
  assert.ok(Math.abs(pitch(beep, 1500, 2600) / 2000 - 1) < 0.005);
  const slow = late(play(1, () => block({ fans: new Float32Array([40]) }))), fast = late(play(1, () => block({ fans: new Float32Array([110]) })));
  assert.ok(loud(fast) > 2 * loud(slow) && loud(slow) > 1e-4);
  assert.ok(Math.abs(pitch(fast, 700, 850) / 770 - 1) < 0.01, 'seven blades, 110 turns a second');
  let n = 0; const click = play(0.5, () => block({ clicks: ++n === 12 ? [0.005] : [] }));
  const first = click.findIndex((v) => Math.abs(v) > 0.01) / RATE;
  assert.ok(first > 0.18 && first < 0.3, `clicked at ${first}`);
});

test('it never cracks: no jumps, never too loud', () => {
  const d = hear(printer(2, (t) => 250 + 250 * Math.sin(t * 9)), 1.8);
  let most = 0, jump = 0; for (let i = 1; i < d.length; i++) { most = Math.max(most, Math.abs(d[i])); jump = Math.max(jump, Math.abs(d[i] - d[i - 1])); }
  console.log(`  loudest ${most.toFixed(2)}, biggest step ${jump.toFixed(3)}`);
  assert.ok(most < 1 && jump < 0.2);
});

test('a jerky page changes nothing you can hear', () => {
  const h = printer(4, () => 200), l = new Listener(); let t = 0.02, k = 0;
  const d = play(3, () => { const s = [1 / 60, 1 / 30, 1 / 60, 1 / 20][k++ % 4]; t += s; return l.block(h, h.sample(t), {}, s, s, 1); });
  assert.ok(Math.abs(pitch(late(d, 1), 150, 380) / 250 - 1) < 0.01);
  const each = Array.from({ length: 50 }, (_, i) => loud(late(d, 1).subarray(i * 960, (i + 1) * 960)));
  assert.ok(Math.min(...each) > 0.6 * Math.max(...each), `loudness ${Math.min(...each)} to ${Math.max(...each)}`);
});

test('it takes little of the processor', () => {
  const busy = () => block({ steps: 4, motors: Float32Array.from({ length: 4 * 7 }, (_, i) => 3 + i), gains: new Float32Array(7).fill(1), fans: new Float32Array([110, 200, 60]), tones: new Float32Array([2000]) });
  play(3, busy); const from = performance.now(); play(10, busy); const share = (performance.now() - from) / 10000;
  console.log(`  ${(share * 100).toFixed(1)}% of a core with 7 motors, 3 fans and a beeper`);
  assert.ok(share < 0.05);
});
