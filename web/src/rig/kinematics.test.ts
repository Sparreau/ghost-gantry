import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Kinematics, nudge, type MotionState } from './kinematics.ts';
import { apply, cross, unit } from './math.ts';
import { problems, type V3 } from './structure.ts';
import { catalog } from './standin/catalog.ts';
import { voron24 } from './standin/voron24.ts';

const near = (got: number, want: number, tol: number, what: string) =>
  assert.ok(Math.abs(got - want) <= tol, `${what}: got ${got}, expected ${want} within ${tol}`);

/** What the simulator would send with the nozzle here on a level gantry. */
function level(k: Kinematics, x: number, y: number, z: number, tap = 0): MotionState {
  const p = k.structure.pose.xyz;
  const dx = x - p[0], dy = y - p[1], dz = z - tap - p[2];
  const turn = 2 * Math.PI;
  return {
    xyz: [x, y, z], gantry: [z - tap, z - tap, z - tap, z - tap], tap,
    motors: {
      stepper_x: ((dx + dy) / 40) * turn, stepper_y: ((dx - dy) / 40) * turn,
      stepper_z: (dz / 8) * turn, stepper_z1: (dz / 8) * turn, stepper_z2: (dz / 8) * turn, stepper_z3: (dz / 8) * turn, extruder: 0,
    },
  };
}
const at = (k: Kinematics, id: string) => k.wheelAngles[k.wheel(id)];

test('the stand-in structure has nothing wrong with it', () => {
  for (const size of [250, 300, 350] as const) assert.deepEqual(problems(voron24({ size })), []);
});

test('10 mm in X turns both motors and every idler by the right amount and way', () => {
  const k = new Kinematics(voron24());
  const s0 = level(k, 100, 100, 50), s1 = level(k, 110, 100, 50);
  k.update(s0);
  const before = k.wheelAngles.slice();
  k.update(s1);
  const turn = (id: string) => at(k, id) - before[k.wheel(id)];
  const quarter = Math.PI / 2; // 10 mm on a 20 tooth pulley, 40 mm a turn
  // Seen from above, +X takes belt off B's left side and pulls it round clockwise; A is mirrored.
  // The B belt gets longer from the carriage to its pulley, so belt runs back toward the carriage.
  near(Math.abs(turn('b_pulley')), quarter, 1e-9, 'B pulley'); near(Math.abs(turn('a_pulley')), quarter, 1e-9, 'A pulley');
  near(turn('b_pulley'), -quarter, 1e-9, 'B pulley direction'); near(turn('a_pulley'), -quarter, 1e-9, 'A pulley direction');

  // Each idler: 10 mm of belt over its own radius. Smooth bearings touch the belt's back, 0.376 mm
  // outside its pitch line; toothed idlers mesh.
  const bearing = 10 / (6.5 + 0.376), toothed = 10 / (20 / Math.PI);
  const expect: Record<string, number> = {
    b_joint_left: -toothed, b_front: bearing, b_rear_left: bearing, b_drive: bearing, b_rear_right: bearing, b_joint_right: bearing,
    a_joint_right: -toothed, a_front: bearing, a_rear_right: bearing, a_drive: bearing, a_rear_left: bearing, a_joint_left: bearing,
  };
  for (const [id, want] of Object.entries(expect)) near(turn(id), want, 1e-4, id);
});

test('10 mm in Y turns the motors opposite ways, and leaves alone the idlers no belt passes', () => {
  const k = new Kinematics(voron24());
  k.update(level(k, 100, 100, 50));
  const before = k.wheelAngles.slice();
  k.update(level(k, 100, 110, 50));
  const turn = (id: string) => at(k, id) - before[k.wheel(id)];
  near(turn('b_pulley'), -Math.PI / 2, 1e-9, 'B pulley');
  near(turn('a_pulley'), Math.PI / 2, 1e-9, 'A pulley');
  // Moving only Y, the belt doesn't move past the beam's own idlers: X hasn't changed.
  near(turn('b_joint_left'), 0, 1e-4, 'left joint, B'); near(turn('b_joint_right'), 0, 1e-4, 'right joint, B');
  near(turn('b_front'), 10 / 6.876, 1e-3, 'front idler, B');
  near(turn('a_front'), -10 / 6.876, 1e-3, 'front idler, A');
});

test('belts agree with the motor angles in the stream, in every direction', () => {
  const k = new Kinematics(voron24());
  k.update(level(k, 20, 30, 5));
  for (const p of [[330, 20, 5], [330, 340, 200], [5, 340, 330], [175, 175, 1]] as V3[]) {
    k.update(level(k, ...p));
    for (const id of ['b_pulley', 'a_pulley', 'z0_pulley', 'z1_pulley', 'z2_pulley', 'z3_pulley']) near(k.mismatch(k.wheel(id)), 0, 0.01, `${id} at ${p}`);
  }
  k.structure.motors.forEach((m, i) => {
    if (m.id === 'extruder') return;
    near(k.motorTurnsPerMm[i], m.id.startsWith('stepper_z') ? 1 / 8 : 1 / 40, 1e-6, `${m.id} turns per mm`);
  });
});

test('open belts keep their length within 0.05 mm anywhere in the build area', () => {
  for (const size of [250, 300, 350] as const) {
    const k = new Kinematics(voron24({ size }));
    const { min, max } = k.structure.build;
    let worst = 0, where = '';
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) for (let n = 0; n <= 4; n++) {
      const p: V3 = [min[0] + ((max[0] - min[0]) * i) / 8, min[1] + ((max[1] - min[1]) * j) / 8, min[2] + ((max[2] - min[2]) * n) / 4];
      k.update(level(k, ...p));
      for (const b of k.belts) {
        const d = Math.abs(b.path.length - b.restLength);
        if (d > worst) { worst = d; where = `${b.belt.id} at ${p}`; }
      }
    }
    console.log(`  ${size}: worst change ${worst.toFixed(5)} mm, ${where}`);
    assert.ok(worst < 0.05, `${size}: ${worst} mm, ${where}`);
  }
});

test('belt length holds with the gantry 8 mm out of level', () => {
  const k = new Kinematics(voron24());
  const s = level(k, 300, 40, 60);
  k.update({ ...s, gantry: [56, 60, 64, 60] });
  for (const b of k.belts) near(b.path.length, b.restLength, 0.05, b.belt.id);
});

test('the gantry goes through all four corner heights, and the nozzle is where the frame says', () => {
  const k = new Kinematics(voron24());
  const rest = k.structure.pose.xyz[2];
  // A flat but tilted gantry: height = 40 + slopes. Front left, rear left, rear right, front right.
  const h = [36, 41, 48, 43] as const;
  k.update({ ...level(k, 60, 280, 42), gantry: h });
  k.structure.corners.forEach((c, i) => near(apply(k.body('gantry'), c.at)[2] - c.at[2] + rest, h[i], 1e-9, `corner ${c.id}`));
  const tip = apply(k.body('toolhead'), k.structure.nozzle.at);
  near(tip[0], 60, 1e-6, 'nozzle X'); near(tip[1], 280, 1e-6, 'nozzle Y');
  // Z carriages go straight up their rails.
  const c = apply(k.body('z2_carriage'), k.structure.corners[2].at);
  near(c[0], k.structure.corners[2].at[0], 1e-12, 'carriage X'); near(c[2] - k.structure.corners[2].at[2] + rest, 48, 1e-12, 'carriage Z');
});

test('on a twisted gantry the beam hangs between the rails', () => {
  const k = new Kinematics(voron24());
  const h = [40, 38, 40, 38] as const; // no plane fits
  for (const [x, y] of [[20, 20], [330, 20], [175, 175], [20, 340], [330, 340]]) {
    const at = k.structure.corners.map((c) => c.at);
    const u = (x - at[0][0]) / (at[2][0] - at[0][0]), v = (y - at[0][1]) / (at[2][1] - at[0][1]);
    const left = h[0] + (h[1] - h[0]) * v, right = h[3] + (h[2] - h[3]) * v;
    k.update({ ...level(k, x, y, left + (right - left) * u), gantry: h });
    near(k.heightError, 0, 0.02, `nozzle height at ${x}, ${y}`);
  }
});

test('Tap lifts the toolhead and nothing else', () => {
  const k = new Kinematics(voron24());
  k.update(level(k, 175, 175, 0.2)); const tool = apply(k.body('toolhead'), [127, 131, 60]), car = apply(k.body('x_carriage'), [127, 131, 60]);
  k.update({ ...level(k, 175, 175, 0.2), gantry: [-1.54, -1.54, -1.54, -1.54], tap: 1.74 });
  near(apply(k.body('toolhead'), [127, 131, 60])[2], tool[2], 1e-9, 'toolhead stays put on the bed');
  near(apply(k.body('x_carriage'), [127, 131, 60])[2], car[2] - 1.74, 1e-9, 'carriage goes on down');
  near(k.heightError, 0, 1e-9, 'nozzle height');
});

test('Z motors turn five times for one turn of the drive shaft, and lift their own corner', () => {
  const k = new Kinematics(voron24());
  const s0 = level(k, 100, 100, 50);
  k.update(s0);
  const before = k.wheelAngles.slice(), motor0 = k.motorAngles.slice(), travel = k.belts.map((b) => b.travel);
  const s1 = nudge(s0, 'z2', 8); s1.motors = { ...s0.motors, stepper_z2: s0.motors.stepper_z2 + 2 * Math.PI };
  k.update(s1);
  const turn = (id: string) => at(k, id) - before[k.wheel(id)];
  near(turn('z1_idler'), 0, 1e-6, 'idler of another corner');
  near(Math.abs(k.motorAngles[4] - motor0[4]), 2 * Math.PI, 1e-9, 'motor'); near(Math.abs(turn('z2_big_pulley')), (2 * Math.PI) / 5, 1e-9, '80 tooth pulley');
  near(turn('z2_pulley'), turn('z2_big_pulley'), 1e-12, 'pulleys on one shaft');
  near(Math.abs(turn('z2_idler')), 8 / (20 / Math.PI), 1e-6, 'top idler');
  near(turn('z1_pulley'), 0, 1e-12, 'another corner');
  const loop = k.belts.findIndex((b) => b.belt.id === 'z2_loop');
  // 16 teeth of belt for one turn of a 16 tooth pulley. The CAD's wheels sit 0.4 mm further apart than
  // a 188 mm belt needs, so its teeth are drawn 0.2% apart.
  near(Math.abs(k.belts[loop].travel - travel[loop]) / (2 * k.belts[loop].stretch), 16, 1e-9, 'drive belt travel in teeth');
  near(k.belts[loop].stretch, 1, 0.003, 'fit of the drive belt');
});

test('both sides of a Z belt loop pass the same length', () => {
  const k = new Kinematics(voron24());
  k.update(level(k, 100, 100, 10));
  const b = k.belts.find((q) => q.belt.id === 'z0_belt')!;
  const first = b.path.segments[7], last = b.path.segments[(b.path.segmentCount - 1) * 8 + 7];
  k.update(level(k, 100, 100, 110));
  near(b.path.segments[7] - first, 100, 1e-9, 'lower run'); near(last - b.path.segments[(b.path.segmentCount - 1) * 8 + 7], 100, 1e-9, 'upper run');
});

test('Galileo 2: nine motor turns to one of the drive gear, and planets that roll in the ring', () => {
  const k = new Kinematics(voron24());
  const s = level(k, 100, 100, 50);
  k.update(s); const before = k.wheelAngles.slice(), orbit = k.orbitAngles.slice();
  k.update({ ...s, motors: { ...s.motors, extruder: 9 * 2 * Math.PI } });
  const turn = (id: string) => (at(k, id) - before[k.wheel(id)]) / (2 * Math.PI);
  // The shaft faces the front, and seen from there it turns left as filament goes in.
  near(turn('sun'), -9, 1e-9, 'motor gear'); near(turn('drive_gear'), -1, 1e-9, 'drive gear');
  near(turn('pressure_bearing'), 46.7 / (2 * Math.PI * 5.5), 1e-9, 'pressure bearing, rolled by 46.7 mm of filament');
  near((k.orbitAngles[k.wheel('planet_1')] - orbit[k.wheel('planet_1')]) / (2 * Math.PI), -1, 1e-9, 'planet round the sun');
  near(turn('planet_1'), 72 / 31 - 1, 1e-9, 'planet about itself');
});

test('extruding moves filament down, between the drive gear and what presses on it', () => {
  for (const S of [voron24(), ...catalog()]) {
    const k = new Kinematics(S), s = level(k, 100, 100, 50), nozzle = S.nozzle.at;
    k.update(s); const before = k.wheelAngles.slice();
    k.update({ ...s, motors: { ...s.motors, extruder: 1 } });
    for (const w of S.wheels.filter((q) => q.id === 'drive_gear' || q.id === 'idler_gear' || q.filament)) {
      // Speed of the wheel's rim where it touches the filament, which hangs above the nozzle.
      const spin = k.wheelAngles[k.wheel(w.id)] - before[k.wheel(w.id)], a = unit(w.axis).map((c) => c * spin) as V3;
      const rim = cross(a, [Math.sign(nozzle[0] - w.center[0]) * (w.radius ?? 7), 0, 0]);
      assert.ok(rim[2] < -0.5, `${S.printer} ${w.id}: ${rim[2]} mm`);
    }
  }
});

test('Tap lifts its block up a rail that stays on the carriage', () => {
  const all = [voron24(), ...catalog()], tapless = all.filter((S) => !S.rails!.some((r) => r.id === 'tap_rail'));
  assert.deepEqual(tapless.map((S) => S.printer), ['voron24-330-emu', 'voron24-350-a4t-xol']);   // the first's probe isn't chosen yet, and a Xol carriage has none
  for (const S of all) {
    if (tapless.includes(S)) continue;
    assert.equal(S.rails!.find((r) => r.id === 'tap_rail')!.body, 'x_carriage');
    assert.equal(S.carriages!.find((r) => r.id === 'tap_block')!.body, 'toolhead');
  }
});

test('the real structures: right belt lengths, motors and directions', () => {
  assert.ok(catalog().length);
  for (const S of catalog()) {
    assert.deepEqual(problems(S), [], S.printer);
    const k = new Kinematics(S), { min, max } = S.build;
    let worst = 0;
    for (const x of [min[0], 100, max[0]]) for (const y of [min[1], 150, max[1]]) for (const z of [min[2], max[2]]) {
      k.update(level(k, x, y, z));
      for (const b of k.belts) worst = Math.max(worst, Math.abs(b.path.length - b.restLength));
      for (const w of ['b_pulley', 'a_pulley', 'z0_pulley', 'z1_pulley', 'z2_pulley', 'z3_pulley']) near(k.mismatch(k.wheel(w)), 0, 0.02, `${w} at ${x}, ${y}, ${z}`);
    }
    console.log(`  ${S.printer}: worst change ${worst.toFixed(4)} mm`);
    assert.ok(worst < 0.05);
  }
});

test('when the gantry twists, belt teeth stay with the pulley and the difference goes to the clamp', () => {
  const k = new Kinematics(voron24()), s = level(k, 100, 100, 50), z2 = k.belts.find((b) => b.belt.id === 'z2_belt')!;
  k.update(s);
  // One corner alone, from 0 to 8 mm: a flat gantry can follow it three quarters of the way.
  let last = 0, jumps = 0;
  for (let mm = 0; mm <= 8; mm += 0.01) {
    const n = nudge(s, 'z2', mm); n.motors = { ...s.motors, stepper_z2: s.motors.stepper_z2 + (mm / 8) * 2 * Math.PI };
    k.update(n);
    const teeth = (z2.travel - z2.slip) / 2;
    near(teeth, Math.round(teeth), 1e-9, 'whole teeth between where the belt is and where it is drawn');
    assert.ok(z2.travel > -4.01 && z2.travel < 0.11, `drawn ${z2.travel} mm along`);
    if (Math.abs(z2.travel - last) > 0.5) jumps++;
    last = z2.travel;
  }
  near(Math.abs(z2.slip), 8 / 4, 0.1, 'slip'); assert.ok(jumps <= 2, `${jumps} jumps`);
  near(Math.abs(k.mismatch(k.wheel('z2_pulley'))), Math.abs(z2.slip), 1e-9, 'mismatch');
});
