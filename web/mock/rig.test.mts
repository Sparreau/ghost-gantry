// The drawn rig, without a graphics card: are the meshes where the kinematics say?
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three/webgpu';
import { History, type Frame } from '../src/live/index.ts';
import { Rig, voron24, voron24Model } from '../src/rig/index.ts';
import { MockMachine, FANS, MOTORS } from './sim/machine.mts';

const S = voron24({ size: 350 });
const TAU = Math.PI * 2;
const state = (xyz: [number, number, number], gantry?: number[], tap = 0) => ({ motors: Object.fromEntries(S.motors.map((m) => [m.id, 0])), xyz: Float64Array.from(xyz), gantry: Float64Array.from(gantry ?? Array(4).fill(xyz[2] - tap)), tap });

/** Puts true motor angles in a state, from where it is. */
function drive(rig: Rig, from: ReturnType<typeof state>, to: ReturnType<typeof state>) {
  const d = (a: ArrayLike<number>, b: ArrayLike<number>, i: number) => b[i] - a[i];
  const dx = d(from.xyz, to.xyz, 0), dy = d(from.xyz, to.xyz, 1);
  to.motors.stepper_x = ((dx + dy) / 40) * TAU; to.motors.stepper_y = ((dx - dy) / 40) * TAU;
  ['stepper_z', 'stepper_z1', 'stepper_z2', 'stepper_z3'].forEach((m, i) => { to.motors[m] = (d(from.gantry, to.gantry, i) / 8) * TAU; });
  rig.update(to as never, { step: 0 });
}

test('belt teeth sit in the grooves of every pulley and toothed idler, wherever the printer is', () => {
  const rig = new Rig(S), first = state([10, 20, 30]);
  rig.update(first as never, { step: 0 });
  const worst = new Map<string, number>();
  for (const p of [[10, 20, 30], [10.37, 20, 30], [123.4, 77.7, 31.3], [349, 349, 200.123], [200.5, 3.3, 5]] as [number, number, number][]) {
    drive(rig, first, state(p));
    rig.root.updateMatrixWorld(true);
    const k = rig.kinematics, at: [number, number, number, number] = [0, 0, 0, 0];
    for (const b of k.belts) b.path.touches.forEach((t, i) => {
      const step = b.belt.path[i], w = b.wheels[i];
      if (w < 0 || !('contact' in step) || step.contact !== 'teeth' || !S.wheels[w].teeth) return;
      const rotor = rig.root.getObjectByName(`wheel:${S.wheels[w].id}`)!.children.at(-1)!, body = rig.body(b.belt.body)!;
      const pitch = b.path.closed ? b.restLength / Math.round(b.restLength / 2) : 2, arc = t.wrap * Math.abs(t.r), N = S.wheels[w].teeth!;
      for (let n = Math.ceil((t.s - b.travel) / pitch); n * pitch + b.travel < t.s + arc; n++) {
        b.path.at((((n * pitch + b.travel) % b.path.length) + b.path.length) % b.path.length, at);
        const q = new THREE.Vector3(...[0, 1, 2].map((c) => b.origin[c] + b.u[c] * at[0] + b.v[c] * at[1]) as [number, number, number]);
        rotor.worldToLocal(q.applyMatrix4(body.matrixWorld));
        // A groove points along +X, and every 1/N of a turn after it.
        const off = (Math.atan2(q.y, q.x) / TAU) * N, miss = Math.abs(off - Math.round(off)) * 2;
        worst.set(S.wheels[w].id, Math.max(worst.get(S.wheels[w].id) ?? 0, miss));
      }
    });
  }
  console.log(`  worst miss, mm: ${[...worst].map(([id, d]) => `${id} ${d.toFixed(3)}`).join(', ')}`);
  assert.ok(worst.size >= 14);
  for (const [id, d] of worst) assert.ok(d < 0.15, `${id}: a tooth is ${d.toFixed(2)} mm from its groove`);
});

test('gears mesh: a tooth of one always meets a gap of the other', () => {
  const rig = new Rig(S), s = state([100, 100, 10]);
  let worst = 0;
  for (const e of [0, 0.3, 1.7, 22.2]) {
    s.motors.extruder = e; rig.update(s as never, { step: 0 }); rig.root.updateMatrixWorld(true);
    const seat = (id: string) => rig.root.getObjectByName(`wheel:${id}`)!, tooth = (id: string, toward: THREE.Vector3, N: number) => {
      const q = seat(id).children.at(-1)!.worldToLocal(toward.clone()), a = (Math.atan2(q.y, q.x) / TAU) * N; return a - Math.floor(a);
    };
    for (const [a, b] of [['sun', 'planet_1'], ['sun', 'planet_2'], ['sun', 'planet_3']]) {
      const A = S.wheels.find((w) => w.id === a)!, B = S.wheels.find((w) => w.id === b)!, pa = seat(a).getWorldPosition(new THREE.Vector3()), pb = seat(b).getWorldPosition(new THREE.Vector3());
      const sum = tooth(a, pb, A.teeth!) + tooth(b, pa, B.teeth!), same = Math.abs(sum - Math.round(sum - 0.5) - 0.5);
      worst = Math.max(worst, same);
    }
  }
  console.log(`  worst: ${worst.toFixed(4)} of a tooth`);
  assert.ok(worst < 0.01);
});

test('parts of a loaded model go to their bodies without moving', () => {
  const rig = new Rig(S), model = voron24Model(S), before = new Map<string, THREE.Vector3>();
  // The rig starts in the CAD pose, so attaching must leave every part exactly where it was.
  model.updateMatrixWorld(true);
  model.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.name) before.set(o.name, new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3())); });
  const r = rig.attachModel(model);
  assert.deepEqual(r.missing, []);
  rig.root.updateMatrixWorld(true);
  let worst = 0;
  rig.root.traverse((o) => { const p = before.get(o.name); if (p) worst = Math.max(worst, p.distanceTo(new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()))); });
  assert.ok(before.size > 20 && worst < 1e-6, `${worst} m`);
  assert.equal(rig.body('toolhead')!.getObjectByName('nozzle') !== undefined, true);

  // And afterwards the nozzle goes where the frame says.
  rig.update(state([300, 40, 57.5], [57, 57.2, 57.8, 57.6], 0) as never, { step: 0 }); rig.root.updateMatrixWorld(true);
  const tip = new THREE.Box3().setFromObject(rig.root.getObjectByName('nozzle')!), c = tip.getCenter(new THREE.Vector3());
  assert.ok(Math.abs(c.x * 1000 - 300) < 0.05 && Math.abs(-c.z * 1000 - 40) < 0.05, `${c.x * 1000}, ${-c.z * 1000}`);
});

test('a chain is made of copies of the CAD\'s own link, and one of them lies exactly on it', () => {
  const base = voron24({ size: 350 }), c = base.chains!.find((q) => q.id === 'y_chain')!, n = Math.round(c.length / c.pitch!);
  // The CAD's chain, as the import makes it: every link a node with two levels of detail. Link 2 is on the first run.
  const model = new THREE.Group(), names: string[] = [], pitch = c.length / n, at = (i: number) => new THREE.Vector3(c.from.at[0], c.from.at[1] - (i + 0.5) * pitch, c.from.at[2]);
  for (let i = 0; i < n; i++) {
    const link = new THREE.Group(), p = at(Math.min(i, 5)); link.name = `link_${i}`; link.userData.cad_path = `Y chain/link:${i}`; names.push(link.userData.cad_path);
    for (const lod of [0, 1]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.01, 0.02 - lod * 0.002).translate(0.001, 0.002, 0), new THREE.MeshStandardMaterial({ name: 'cad plastic' }));
      m.name = `link_${i}__lod${lod}`; link.add(m);
    }
    link.position.set(p.x / 1000, p.z / 1000, -p.y / 1000); model.add(link);
  }
  model.updateMatrixWorld(true);
  const want = new THREE.Box3().setFromObject(model.children[2].children[0]);
  const S2 = { ...base, bodies: base.bodies.map((b) => ({ ...b, nodes: undefined })), hot: [], chains: base.chains!.map((q) => (q === c ? { ...q, nodes: names, link_node: names[2] } : q)) };
  const rig = new Rig(S2); assert.deepEqual(rig.attachModel(model).missing, []);
  rig.update(rig.kinematics.restState() as never, { step: 0 }); rig.root.updateMatrixWorld(true);
  const chain = rig.chains.find((q) => q.chain.id === 'y_chain')!, [near, far] = chain.object.children as THREE.InstancedMesh[];
  assert.equal(near.count, n); assert.equal((near.material as THREE.Material).name, 'cad plastic'); assert.equal(chain.object.children.length, 2);
  near.geometry.computeBoundingBox();
  const m = new THREE.Matrix4(); near.getMatrixAt(2, m);
  const got = near.geometry.boundingBox!.clone().applyMatrix4(m.premultiply(near.matrixWorld));
  assert.ok(got.min.distanceTo(want.min) < 1e-6 && got.max.distanceTo(want.max) < 1e-6, `${JSON.stringify(got)} is not ${JSON.stringify(want)}`);
  assert.equal(model.getObjectByName('link_2'), undefined, 'the CAD chain is gone');
  const camera = new THREE.PerspectiveCamera(); camera.position.set(5, 5, 5); camera.updateMatrixWorld();
  rig.update(rig.kinematics.restState() as never, { step: 0, camera }); assert.deepEqual([near.visible, far.visible], [false, true], 'simpler links far away');
});

test('a build can leave out groups of its model, and still use a part from inside one', () => {
  const model = new THREE.Group(), group = (name: string, ...inside: THREE.Object3D[]) => { const g = new THREE.Group(); g.name = name; if (inside.length) g.add(...inside); return g; };
  // Two groups with the same short name, as in the Voron.
  model.add(group('gantry', group('chain_end'), group('idlers', group('kept_bearing'), group('old_cover'))), group('x_beam', group('chain_end')));
  const S2 = { ...voron24({ size: 330 }), hot: [], model: { files: [], without: ['gantry/chain_end', 'gantry/idlers'] } };
  S2.bodies = S2.bodies.map((b) => ({ ...b, nodes: b.id === 'gantry' || b.id === 'x_beam' ? [b.id] : undefined }));
  S2.wheels = S2.wheels.map((w) => (w.id === 'b_front' ? { ...w, nodes: ['kept_bearing'] } : w));
  const rig = new Rig(S2); assert.deepEqual(rig.attachModel(model).missing, []);
  const inside = (body: string, name: string) => !!rig.bodies.get(body)!.getObjectByName(name);
  assert.deepEqual([inside('gantry', 'chain_end'), inside('gantry', 'idlers'), inside('gantry', 'old_cover'), inside('gantry', 'kept_bearing'), inside('x_beam', 'chain_end')], [false, false, false, true, true]);
  assert.deepEqual(new Rig({ ...S2, model: { files: [], without: ['gantry/no_such'] } }).attachModel(new THREE.Group()).missing.includes('gantry/no_such'), true);
});

test('fast wheels, fans and belts blur, slow and paused ones are sharp', () => {
  const rig = new Rig(S), a = state([100, 100, 10]), wheel = () => (rig.root.getObjectByName('wheel:b_pulley')!.children.at(-1)!.children.find((o) => (o as THREE.Mesh).morphTargetInfluences) as THREE.Mesh).morphTargetInfluences![0];
  const go = (dx: number, fan: number, step: number) => {
    rig.update({ ...a, fanRun: { hotend_fan: 0 } } as never, { step: 0 });
    const b = state([100 + dx, 100, 10]); drive2(b, dx); rig.update({ ...b, fanRun: { hotend_fan: fan } } as never, { step });
    const f = rig.fans.find((q) => q.fan.id === 'hotend_fan')!;
    return { wheel: wheel(), disc: f.disc.visible };
  };
  const drive2 = (b: ReturnType<typeof state>, dx: number) => { b.motors.stepper_x = (dx / 40) * TAU; b.motors.stepper_y = (dx / 40) * TAU; };
  // 300 mm/s for one 60 Hz frame; the same at a hundredth of the speed; and paused.
  assert.deepEqual(go(5, 1 / 60, 1 / 60), { wheel: 1, disc: true });
  assert.deepEqual(go(0.025, 1 / 12000, 1 / 12000), { wheel: 0, disc: false });
  assert.deepEqual(go(5, 1 / 60, 0), { wheel: 0, disc: false });
});

test('the whole update takes under 1 ms a frame', () => {
  const m = new MockMachine(), rig = new Rig(S);
  rig.attachModel(voron24Model(S));
  rig.hello({ corners: [[-60, -10], [-60, 400], [390, 400], [390, -10]] });
  const h = new History({ motors: MOTORS, sensors: ['extruder', 'heater_bed', 'chamber'], heaters: ['extruder', 'heater_bed'], fans: FANS } as never);
  const camera = new THREE.PerspectiveCamera(); camera.position.set(0.3, 0.3, 0.1); camera.updateMatrixWorld();
  while (m.layerNumber < 2) m.tick();
  const cost: number[] = [];
  for (let f = 0; f < 3000; f++) {
    for (let i = 0; i < 8; i++) m.tick();
    h.push({ type: 'frame', t: m.t, motors: Object.fromEntries(MOTORS.map((n, i) => [n, m.motor(i)])), xyz: m.xyz, gantry: m.gantry, tap: m.tap, temps: m.temps, targets: m.targets, fans: m.fans, leds: m.leds, displays: { mini12864: { width: 128, height: 64, on: true, pixels: m.picture } }, print: { state: 'printing' }, beads: 0, plate: 1 } as Frame);
    const t0 = performance.now(), s = h.sample(m.t - 0.004);
    rig.update(s, { step: 0.016, camera });
    cost.push(performance.now() - t0);
  }
  const late = cost.slice(500).sort((a, b) => a - b), mean = late.reduce((a, b) => a + b, 0) / late.length;
  console.log(`  mean ${mean.toFixed(3)} ms, median ${late[late.length >> 1].toFixed(3)}, 99% ${late[Math.floor(late.length * 0.99)].toFixed(3)}, worst ${late.at(-1)!.toFixed(2)}`);
  // The slowest few in a hundred show what else this PC was doing (0.4 ms at 99% when quiet).
  assert.ok(mean < 1 && late[Math.floor(late.length * 0.95)] < 1);
});

test('a CAD pulley is turned to fit the belt, blurs, and spins about its own axis', () => {
  const base = voron24({ size: 350 }), at = base.wheels.find((w) => w.id === 'b_pulley')!, r = 20 / Math.PI - 0.254;
  for (const turned of [0, 0.07, 0.2, -1.3]) {
    // A made-up CAD part: 20 round grooves, at an angle of its own, as a glTF node in meters, Y up.
    const p: number[] = [], n: number[] = [], idx: number[] = [], M = 400;
    for (let i = 0; i <= M; i++) for (const z of [-3.5, 3.5]) {
      const a = (i / M) * TAU, deep = Math.max(0, Math.cos((a - turned) * 20) - 0.2) / 0.8, R = r - 0.75 * deep;
      const x = at.center[0] + R * Math.cos(a), y = at.center[1] + R * Math.sin(a), h = at.center[2] + z;
      p.push(x / 1000, h / 1000, -y / 1000); n.push(Math.cos(a), 0, -Math.sin(a));
    }
    for (let i = 0; i < M; i++) idx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3)); g.setIndex(idx);
    const part = new THREE.Mesh(g, new THREE.MeshStandardMaterial()), model = new THREE.Group(), folder = new THREE.Group();
    part.name = 'pulley_1'; part.userData.cad_path = 'AB_Drive/pulley'; folder.name = 'AB_Drive'; folder.add(part); model.add(folder);
    const structure = { ...base, bodies: base.bodies.map((b) => ({ ...b, nodes: b.id === 'gantry' ? ['AB_Drive'] : undefined })), hot: [], wheels: base.wheels.map((w) => (w.id === 'b_pulley' ? { ...w, nodes: ['AB_Drive/pulley'] } : w)) };
    const rig = new Rig(structure); assert.deepEqual(rig.attachModel(model).missing, []);
    const plain = new Rig(base), s = state([200, 30, 5]); drive(plain, state([1, 2, 3]), s); drive(rig, state([1, 2, 3]), s);
    plain.root.updateMatrixWorld(true); rig.root.updateMatrixWorld(true);
    const rotor = (q: Rig) => q.root.getObjectByName('wheel:b_pulley')!.children.find((o) => o.type === 'Group')!;
    assert.equal(folder.parent, rig.body('gantry')); assert.equal(part.parent, rotor(rig));
    // Deepest point of the CAD part's grooves, in the made-up pulley's frame, whose groove is on +X.
    let c = 0, k = 0; const v = new THREE.Vector3(), P = part.geometry.getAttribute('position');
    for (let i = 0; i < P.count; i++) { rotor(plain).worldToLocal(part.localToWorld(v.fromBufferAttribute(P, i))); const a = Math.atan2(v.y, v.x) * 20, w = r - Math.hypot(v.x, v.y); c += w * Math.cos(a); k += w * Math.sin(a); }
    const miss = (Math.atan2(k, c) / 20) * (20 / Math.PI);
    assert.ok(Math.abs(miss) < 0.02, `turned ${turned}: ${miss.toFixed(3)} mm off`);
    assert.equal(part.geometry.morphAttributes.position?.length, 1); assert.equal(part.morphTargetInfluences!.length, 1);
  }
});

test('the stand-in passes the same checks a CAD structure must', async () => {
  const { check } = await import('../src/rig/tools/check-structure.mts'), { mkdtempSync, rmSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'gg-live-')), file = join(dir, 's.json');
  try {
    writeFileSync(file, JSON.stringify(S)); const good = await check(file);
    assert.deepEqual(good.errors, []); assert.ok(!good.notes.some((n) => n.startsWith('schema not checked')));
    const bad = structuredClone(S); bad.belts[0].teeth_side = 'right'; writeFileSync(file, JSON.stringify(bad));
    assert.ok((await check(file)).errors.length > 0, 'a belt inside out goes unnoticed');
    const wrong = { ...structuredClone(S), printer: 5 }; writeFileSync(file, JSON.stringify(wrong));
    assert.ok((await check(file)).errors.some((e) => e.startsWith('schema')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
