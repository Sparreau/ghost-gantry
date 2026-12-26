import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LaneTurns, turnAbout, windingRadius, type ChangerShape, type V3 } from './turns.ts';

const shape: ChangerShape = JSON.parse(readFileSync(new URL('../../../catalog/emu/changer.json', import.meta.url), 'utf8'));
const near = (got: number, want: number, tol = 1e-9) => assert.ok(Math.abs(got - want) <= tol, `got ${got}, expected ${want}`);
const apply = (m: number[], [x, y, z]: V3) => [0, 1, 2].map((i) => m[i]! * x + m[4 + i]! * y + m[8 + i]! * z + m[12 + i]!);

test('the winding gets thinner as the spool empties', () => {
  const { spool } = shape.lanes[0]!;
  near(windingRadius(spool, 0), spool.hub_radius);
  near(windingRadius(spool, 1e9), spool.radius * 0.95);
  assert.ok(windingRadius(spool, 100_000) < windingRadius(spool, 300_000));
});

test('pulling one turn of filament turns the spool once, and the rollers the other way', () => {
  const lane = new LaneTurns(shape.lanes[3]!);
  lane.update({ tip: 1, left: 300_000, slipped: 0 }, 0);
  const round = 2 * Math.PI * windingRadius(shape.lanes[3]!.spool, 300_000);
  lane.update({ tip: 1, left: 300_000 - round, slipped: 0 }, 1.5);
  near(lane.spool, 2 * Math.PI, 0.01);
  near(lane.gear, 1.5);
  near(lane.rollers[0]!, -lane.spool * shape.lanes[3]!.spool.radius / shape.lanes[3]!.rollers[0]!.radius, 1e-6);
});

test('unloading winds it back', () => {
  const lane = new LaneTurns(shape.lanes[0]!);
  for (const left of [9000, 8000, 7000, 8000, 9000]) lane.update({ tip: 1, left, slipped: 0 }, 0);
  near(lane.spool, 0);
});

test('a new spool, or a jump in the replay, does not spin it', () => {
  const lane = new LaneTurns(shape.lanes[0]!);
  lane.update({ tip: 1, left: 1000, slipped: 0 }, 0);
  lane.update({ tip: null, slipped: 0 }, 0);
  lane.update({ tip: 1, left: 390_000, slipped: 0 }, 0);
  near(lane.spool, 0);
});

test('parts turn in place, about the CAD axis', () => {
  const { center, axis } = shape.lanes[9]!.gear;
  const c: V3 = [center[0] / 1000, center[2] / 1000, -center[1] / 1000];
  apply(turnAbout(center, axis, 1.234), c).forEach((v, i) => near(v, c[i]!, 1e-12));
  // About +X, a quarter turn takes what was behind (CAD +Y) to the top (CAD +Z).
  assert.deepEqual(axis, [1, 0, 0]);
  const behind: V3 = [c[0], c[1], c[2] - 0.01], above: V3 = [c[0], c[1] + 0.01, c[2]];
  apply(turnAbout(center, axis, Math.PI / 2), behind).forEach((v, i) => near(v, above[i]!, 1e-12));
});

test('every lane has its own gear, one pitch from the next', () => {
  assert.equal(shape.lanes.length, 10);
  for (let i = 1; i < 10; i++) near(shape.lanes[i]!.gear.center[0] - shape.lanes[i - 1]!.gear.center[0], 92.3, 0.6);
});
