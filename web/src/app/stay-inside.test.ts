import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOM, SUBJECT, StayInside, lowest } from './stay-inside.ts';

/** Stands in for OrbitControls: turns, zooms and pans the way it does, without a mouse. */
function rig(distance = 2.3) {
  const eye = { x: 0, y: 0.25, z: 0.1 + distance }, target = { x: 0, y: 0.25, z: 0.1 };
  const orbit = {
    target, maxPolarAngle: Math.PI * 0.62, turn: 0, lift: 0, zoom: 1, pan: [0, 0, 0],
    update() {
      const v = [eye.x - target.x, eye.y - target.y, eye.z - target.z], d = Math.hypot(...v), around = Math.atan2(v[0], v[2]) + this.turn;
      const down = Math.max(1e-6, Math.min(this.maxPolarAngle, Math.acos(v[1] / d) + this.lift)), r = Math.min(2.3, Math.max(0.03, d * this.zoom));
      target.x += this.pan[0]; target.y += this.pan[1]; target.z += this.pan[2];
      eye.x = target.x + r * Math.sin(down) * Math.sin(around); eye.y = target.y + r * Math.cos(down); eye.z = target.z + r * Math.sin(down) * Math.cos(around);
      this.turn = this.lift = 0; this.zoom = 1; this.pan = [0, 0, 0]; return true;
    },
  };
  new StayInside(eye, orbit); orbit.update();
  return { eye, target, orbit, away: () => Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z) };
}
const inside = (p: { x: number; y: number; z: number }) => (['x', 'y', 'z'] as const).every((k) => p[k] >= ROOM[k][0] - 1e-9 && p[k] <= ROOM[k][1] + 1e-9);

test('turning all the way around, at any height, stays in the room and never jumps', () => {
  for (const lift of [-1.4, -0.9, -0.4, 0, 0.3, 0.6]) {
    const r = rig(); r.orbit.lift = lift; r.orbit.update();
    let was = r.away();
    for (let i = 0; i < 720; i++) {
      r.orbit.turn = Math.PI / 360; r.orbit.update();
      assert.ok(inside(r.eye), `at ${JSON.stringify(r.eye)}`);
      assert.ok(Math.abs(r.away() - was) < 0.06, `jumps ${(r.away() - was).toFixed(3)} m at step ${i}`); was = r.away();
    }
  }
});

test('it goes back out once there is space again', () => {
  const r = rig(); r.orbit.turn = -Math.PI / 2; r.orbit.update();
  assert.ok(Math.abs(r.away() - 1.6) < 1e-6, `${r.away()} m from the left wall`);
  r.orbit.turn = Math.PI / 2; r.orbit.update();
  assert.ok(Math.abs(r.away() - 2.3) < 1e-6, `${r.away()} m`);
});

test('zooming in works at once, also where a wall holds the camera', () => {
  const r = rig(); r.orbit.turn = -Math.PI / 2; r.orbit.update(); r.orbit.zoom = 0.95; r.orbit.update();
  assert.ok(Math.abs(r.away() - 1.6 * 0.95) < 1e-6, `${r.away()} m`);
  r.orbit.update(); assert.ok(Math.abs(r.away() - 1.6 * 0.95) < 1e-6, 'and stays there');
});

test('it never looks up through the bench', () => {
  for (let turn = 0; turn < 6.28; turn += 0.1) for (const zoom of [0.1, 0.3, 1]) {
    const r = rig(); r.orbit.zoom = zoom; r.orbit.lift = 1; r.orbit.update();
    for (let i = 0; i < 20; i++) { r.orbit.turn = turn / 20; r.orbit.lift = 0.1; r.orbit.update(); }
    r.orbit.update();
    // where the line of sight crosses the bench's edge, or the camera if that's closer
    const x = r.eye.x - r.target.x, z = r.eye.z - r.target.z, flat = Math.hypot(x, z);
    const edge = Math.min(x > 0 ? 1.25 / x : -1.2 / x, z > 0 ? 0.42 / z : -0.46 / z, 1), y = r.target.y + (r.eye.y - r.target.y) * edge;
    assert.ok(y > 0.02, `${(y * 1000).toFixed(0)} mm over the bench, turned ${turn.toFixed(1)}, ${flat.toFixed(2)} m away`);
  }
});

test('what you look at stays on the bench or above it', () => {
  const r = rig(); for (const pan of [[0, -3, 0], [9, 0, 0], [0, 0, -9], [-9, 9, 9]]) {
    r.orbit.pan = pan; r.orbit.update();
    for (const k of ['x', 'y', 'z'] as const) assert.ok(r.target[k] >= SUBJECT[k][0] && r.target[k] <= SUBJECT[k][1]);
    assert.ok(inside(r.eye));
  }
});

test('a flight or a jump to a view is not held back by the last distance', () => {
  const r = rig(); r.orbit.turn = -Math.PI / 2; r.orbit.update();
  r.eye.x = 0; r.eye.y = 0.3; r.eye.z = 0.4; r.orbit.update();
  assert.ok(Math.abs(r.away() - Math.hypot(0.05, 0.3)) < 1e-6, `${r.away()} m`);
});

test('beside the bench there is nothing to look over', () => assert.equal(lowest({ x: 0, y: 0.2, z: 1 }, { x: 0, y: 0, z: 2 }, 2), 2));
