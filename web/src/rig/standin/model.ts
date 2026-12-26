// Plain shapes for the stand-in Voron 2.4, at the sizes and places of Voron's CAD, made into a model
// just like a loaded glTF: meters, Y up, one named node per moving body. Real parts replace it.
import * as THREE from 'three/webgpu';
import type { Structure, V3 } from '../structure.ts';
import { cross, sub, unit } from '../math.ts';
import { MeshBuilder, chamferBox, join, type Point2 } from '../three/mesh-builder.ts';
import { railSize } from '../three/carriages.ts';
import { gearOutline } from '../three/wheels.ts';

const mat = (o: THREE.MeshPhysicalMaterialParameters, name: string) => { const m = new THREE.MeshPhysicalNodeMaterial(o); m.name = name; return m; };
export const standinMaterials = () => ({
  extrusion: mat({ color: 0x1a1b1d, metalness: 0.75, roughness: 0.42 }, 'black anodized'),
  main: mat({ color: 0x1c1d20, roughness: 0.5 }, 'printed, black'),
  accent: mat({ color: 0xa3141c, roughness: 0.45 }, 'printed, red'),
  steel: mat({ color: 0xb4b6b9, metalness: 1, roughness: 0.3 }, 'steel'),
  motor: mat({ color: 0x141517, metalness: 0.3, roughness: 0.38 }, 'motor'),
  aluminum: mat({ color: 0xc4c6c9, metalness: 1, roughness: 0.45 }, 'aluminum'),
  copper: mat({ color: 0xb8805a, metalness: 1, roughness: 0.35 }, 'heater block'),
  brass: mat({ color: 0xc89b45, metalness: 1, roughness: 0.3 }, 'nozzle brass'),
  sheet: mat({ color: 0x4a3c22, metalness: 0.55, roughness: 0.62 }, 'PEI sheet'),
  cap: mat({ color: 0x1b6b3a, roughness: 0.5 }, 'rail end cap'),
  panel: mat({ color: 0x0d0e10, roughness: 0.25 }, 'panel'),
});
type Mats = ReturnType<typeof standinMaterials>;

/** 2020 extrusion with its slots, along Z, centered. */
function extrusion(length: number): THREE.BufferGeometry {
  const quarter: Point2[] = [[3.1, 10], [3.1, 8.2], [5.6, 8.2], [5.6, 7], [3.2, 4.4], [4.4, 3.2], [7, 5.6], [8.2, 5.6], [8.2, 3.1], [10, 3.1]];
  const corner: Point2[] = [];
  // One corner of the profile, clockwise from the top slot, then turned four times.
  for (const p of [quarter[4], quarter[3], quarter[2], quarter[1], quarter[0], [9.2, 10] as Point2, [10, 9.2] as Point2, quarter[9], quarter[8], quarter[7], quarter[6], quarter[5]]) corner.push(p);
  const s = new THREE.Shape();
  for (let q = 0; q < 4; q++) corner.forEach(([x, y], i) => {
    const [a, b] = q === 0 ? [x, y] : q === 1 ? [y, -x] : q === 2 ? [-x, -y] : [-y, x];
    if (q === 0 && i === 0) s.moveTo(a, b); else s.lineTo(a, b);
  });
  const hole = new THREE.Path(); hole.absarc(0, 0, 2.1, 0, Math.PI * 2, true); s.holes.push(hole);
  return new THREE.ExtrudeGeometry(s, { depth: length, bevelEnabled: false, curveSegments: 10 }).translate(0, 0, -length / 2);
}

/** Rounded rectangle outline with round holes, along Z from 0. */
function plate(w: number, h: number, r: number, depth: number, holes: [number, number, number][] = [], bevel = 0.6): THREE.BufferGeometry {
  const s = new THREE.Shape(), x = w / 2 - bevel, y = h / 2 - bevel, q = Math.max(0.1, r - bevel);
  s.moveTo(-x + q, -y); s.lineTo(x - q, -y); s.absarc(x - q, -y + q, q, -Math.PI / 2, 0, false); s.lineTo(x, y - q); s.absarc(x - q, y - q, q, 0, Math.PI / 2, false);
  s.lineTo(-x + q, y); s.absarc(-x + q, y - q, q, Math.PI / 2, Math.PI, false); s.lineTo(-x, -y + q); s.absarc(-x + q, -y + q, q, Math.PI, Math.PI * 1.5, false);
  for (const [a, b, c] of holes) { const p = new THREE.Path(); p.absarc(a, b, c + bevel, 0, Math.PI * 2, true); s.holes.push(p); }
  return new THREE.ExtrudeGeometry(s, { depth: depth - 2 * bevel, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 2, curveSegments: 20 }).translate(0, 0, bevel);
}

export function voron24Model(S: Structure, m: Mats = standinMaterials()): THREE.Group {
  const g = S.build.max[0] - 250, R = (x: number) => x + g, B = (y: number) => y + g, T = (z: number) => z + g;
  const root = new THREE.Group(), printer = new THREE.Group(), bodies = new Map<string, THREE.Group>();
  root.name = 'stand-in'; printer.name = 'printer axes'; printer.rotation.x = -Math.PI / 2; printer.scale.setScalar(0.001);
  root.add(printer);
  for (const b of S.bodies) { const o = new THREE.Group(); o.name = `standin ${b.id}`; bodies.set(b.id, o); printer.add(o); }

  const add = (body: string, geometry: THREE.BufferGeometry, material: THREE.Material, name?: string) => {
    const o = new THREE.Mesh(geometry, material);
    if (name) o.name = name;
    o.castShadow = o.receiveShadow = true; bodies.get(body)!.add(o); return o;
  };
  const box = (body: string, x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, material: THREE.Material, c = 0.8, name?: string) =>
    add(body, chamferBox(x1 - x0, y1 - y0, z1 - z0, c).translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), material, name);
  const beam = (body: string, a: V3, b: V3) => {
    const d = sub(b, a), l = Math.hypot(...d), e = extrusion(l);
    if (Math.abs(d[0]) > 1) e.rotateY(Math.PI / 2); else if (Math.abs(d[1]) > 1) e.rotateX(Math.PI / 2);
    return add(body, e.translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2), m.extrusion);
  };

  // Frame.
  const x0 = -68, x1 = R(322), y0 = -28, y1 = B(362), z0 = -48.1, z1 = T(361.9);
  for (const x of [x0, x1]) for (const y of [y0, y1]) beam('frame', [x, y, z0 - 10], [x, y, z1 + 10]);
  for (const z of [z0, z1]) {
    for (const y of [y0, y1]) beam('frame', [x0 + 10, y, z], [x1 - 10, y, z]);
    for (const x of [x0, x1]) beam('frame', [x, y0 + 10, z], [x, y1 - 10, z]);
  }
  box('frame', x0 + 11, x1 - 11, y0 + 11, y1 - 11, -42.1, -38.1, m.panel, 0.4);
  box('frame', x0 - 9, x1 + 9, B(372), B(375), -58, T(371), m.panel, 0.4);
  for (const y of [40, B(210)]) beam('frame', [x0 + 10, y, -28], [x1 - 10, y, -28]);
  box('frame', 0, R(254), 0, B(254), -10.1, -2.34, m.aluminum, 0.8, 'bed_plate');
  box('frame', 1, R(253), 1, B(253), -2.34, 0, m.sheet, 0.3, 'pei_sheet');
  for (const x of [20, R(234)]) for (const y of [40, B(210)]) add('frame', new THREE.CylinderGeometry(5, 5, 8, 28).rotateX(Math.PI / 2).translate(x, y, -14.2), m.brass);
  // Skirt with the display. The left side is off, as if for service, so the Z drives show.
  const cx = (x0 + x1) / 2;
  for (const [a, b] of [[cx + 53, x1 + 10]]) box('frame', a, b, -41, -37, -118, -58.5, m.main, 1);
  box('frame', cx - 53, cx + 53, -39, -10, -118, -112, m.main, 1);
  const d = S.displays![0], n = unit(d.normal), tilt = Math.atan2(n[2], -n[1]);
  add('frame', plate(104, 48, 4, 5, [[-41, -7, 5.2]]).translate(0, 0, -5.4).rotateX(Math.PI / 2 - tilt).translate(d.center[0], d.center[1], d.center[2]), m.accent, 'display bezel');
  add('frame', new THREE.CylinderGeometry(6, 6.6, 12, 40).rotateX(Math.PI / 2).translate(-41, -7, 3).rotateX(Math.PI / 2 - tilt).translate(d.center[0], d.center[1], d.center[2]), m.main, 'knob');
  const fans = S.fans!.filter((f) => f.body === 'frame');
  add('frame', plate(B(370) + 36, 60, 4, 5, fans.map((f): [number, number, number] => [f.center[1] - B(370) / 2 + 18, 0, 28])).rotateX(Math.PI / 2).rotateZ(Math.PI / 2).translate(x1 + 7, (B(370) - 36) / 2, -88.5), m.main, 'side skirt');

  // Rails and their blocks.
  for (const r of S.rails!) {
    const s = railSize(r.size), u = unit(sub(r.end, r.start)), up = unit(r.up), side = cross(up, u), l = Math.hypot(...sub(r.end, r.start)), h = s.rail / 2, k = s.height;
    const gr = s.groove, outline: Point2[] = [[-h, 0], [h, 0], [h, gr - 0.9], [h - 0.5, gr - 0.45], [h - 0.5, gr + 0.45], [h, gr + 0.9], [h, k - 0.4], [h - 0.4, k], [-h + 0.4, k], [-h, k - 0.4], [-h, gr + 0.9], [-h + 0.5, gr + 0.45], [-h + 0.5, gr - 0.45], [-h, gr - 0.9]];
    const shape = new THREE.Shape(outline.map(([x, y]) => new THREE.Vector2(x, y))), e = new THREE.ExtrudeGeometry(shape, { depth: l, bevelEnabled: false });
    const holes: THREE.BufferGeometry[] = [];
    for (let z = 10; z < l; z += 20) holes.push(new THREE.CylinderGeometry(s.rail * 0.31, s.rail * 0.31, 0.04, 24).translate(0, k + 0.012, z));
    const basis = new THREE.Matrix4().set(side[0], up[0], u[0], r.start[0], side[1], up[1], u[1], r.start[1], side[2], up[2], u[2], r.start[2], 0, 0, 0, 1);
    add(r.body, e.applyMatrix4(basis), m.steel, `rail ${r.id}`);
    add(r.body, join(holes.map((q) => q.index ? q : q)).applyMatrix4(basis), m.panel);
    for (const c of S.carriages!.filter((q) => q.rail === r.id)) {
      const [L, W, H] = s.block, top = H + 2, at = (c.center[0] - r.start[0]) * u[0] + (c.center[1] - r.start[1]) * u[1] + (c.center[2] - r.start[2]) * u[2];
      // Real blocks reach down past the balls. This one stops level with them, so they show.
      const half = (body: number, cap: number, gap: number) => {
        const lip = s.groove - 0.05, p: Point2[] = [[-W / 2 + cap, lip], [-h - gap, lip], [-h - gap, k + 0.5], [h + gap, k + 0.5], [h + gap, lip], [W / 2 - cap, lip], [W / 2 - cap, top - cap], [-W / 2 + cap, top - cap]];
        return new THREE.ExtrudeGeometry(new THREE.Shape(p.map(([x, y]) => new THREE.Vector2(x, y))), { depth: body, bevelEnabled: true, bevelSize: 0.3, bevelThickness: 0.3, bevelSegments: 1 });
      };
      add(c.body, half(L - 11, 0.3, 0.9).translate(0, 0, at - (L - 11) / 2).applyMatrix4(basis), m.steel, `block ${c.id}`);
      for (const q of [-1, 1]) add(c.body, half(4, 0.8, 1.9).translate(0, 0, at + (q * (L - 6)) / 2 - 2).applyMatrix4(basis), m.cap);
    }
  }

  // Motors.
  const motor = (body: string, c: V3, axis: V3, length: number) => {
    const e = join([plate(42.3, 42.3, 5, 8), plate(42.3, 42.3, 9, length - 16).translate(0, 0, 8), plate(42.3, 42.3, 5, 8).translate(0, 0, length - 8)].map((q) => q.translate(0, 0, -length)));
    e.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(...axis))).translate(...c);
    add(body, e, m.motor);
  };
  for (const q of S.motors) if (q.id !== 'extruder') motor(q.body, q.id.startsWith('stepper_z') ? q.center : [q.center[0], q.center[1], 62], q.axis, q.id.startsWith('stepper_z') ? 40 : 46);

  // Z drives, top idlers and the shafts between.
  for (const w of S.wheels) {
    if (!/^z\d_/.test(w.id)) continue;
    const [x, y, z] = w.center, out = Math.sign(w.axis[1]);
    if (w.id.endsWith('_idler')) { box('frame', x - 11, x + 11, y - 9, y - 6.8, z - 9, z + 14, m.accent); box('frame', x - 11, x + 11, y + 6.8, y + 9, z - 9, z + 14, m.accent); box('frame', x - 11, x + 11, y - 9, y + 9, z + 10, z + 15, m.main); }
    if (w.id.endsWith('_pulley') && !w.id.includes('motor') && !w.id.includes('big')) {
      const loop = S.wheels.find((q) => q.id === w.id.replace('_pulley', '_big_pulley'))!.center[1];
      add('frame', new THREE.CylinderGeometry(2.5, 2.5, Math.abs(loop - y) + 26, 28).translate(x, (loop + y) / 2, z), m.steel);
      const a = (loop + y) / 2;
      box('frame', x - 16, x + 16, a - 5, a + 5, z - 14, z + 30, m.main, 1.2);
      void out;
    }
  }
  // Clamps from the Z belts to the gantry corners.
  for (const b of S.belts.filter((q) => /^z\d_belt$/.test(q.id))) {
    const p = (b.path[0] as { anchor: { body: string; at: V3 } }).anchor, [x, y] = p.at, side = x > 100 ? 1 : -1;
    box(p.body, x - 4, x + 4, y - 7, y + 7, 57.3, 93, m.accent); box(p.body, side > 0 ? x : x - 14, side > 0 ? x + 14 : x, y - 9, y + 9, 60, 66.5, m.main);
  }

  // Gantry.
  beam('gantry', [-68, -8, 78], [-68, B(342), 78]); beam('gantry', [R(322), -8, 78], [R(322), B(342), 78]); beam('gantry', [7, B(358), 78], [R(247), B(358), 78]);
  for (const [xa, xb, xi] of [[-59, -40, -49], [R(294), R(313), R(303)]]) {
    for (const [a, b] of [[64, 68.6], [87.4, 92]]) box('gantry', xa, xb, -20, 4, a, b, m.main);
    box('gantry', xa, xb, -23, -18.5, 64, 92, m.accent); void xi;
  }
  for (const [xa, xb] of [[-58, 6], [R(248), R(312)]]) {
    box('gantry', xa, xb, B(324), B(371), 62, 67.6, m.main, 1.2);
  }

  // A bolt through each stack of idlers.
  const bolts = new Set<string>();
  for (const w of S.wheels.filter((q) => (q.kind === 'bearing' || q.kind === 'idler') && q.axis[2] === 1)) {
    const at = w.center.slice(0, 2).map(Math.round).join();
    if (bolts.has(at)) continue;
    bolts.add(at);
    add(w.body, new THREE.CylinderGeometry(2.45, 2.45, 28, 28).rotateX(Math.PI / 2).translate(w.center[0], w.center[1], 77), m.steel);
  }

  // X beam and joints.
  beam('x_beam', [-38, 183, 77.9], [R(292), 183, 77.9]);
  for (const [xa, xb] of [[-60, -27], [R(281), R(314)]]) {
    box('x_beam', xa, xb, 145, 194, 87.6, 93, m.main, 1.2); box('x_beam', xa, xb, 145, 194, 57.4, 66.9, m.main, 1.2);
    box('x_beam', xa < 0 ? -79 : xa, xa < 0 ? xb : R(333), 145, 194, 51.5, 57.6, m.main, 1.2);
    box('x_beam', xa, xb, 176, 194, 66.9, 87.6, m.accent, 1);
  }

  // X carriage: holds the belt ends and Tap's fixed half.
  box('x_carriage', 105.4, 148.6, 153.6, 163, 47, 106, m.main, 1.2);
  box('x_carriage', 108, 146, 152.4, 154, 62, 94, m.accent, 0.5);

  // Toolhead.
  add('toolhead', plate(44, 62, 3, 6).rotateX(Math.PI / 2).translate(127, 142.4, 80), m.main, 'tap front');
  const hf = S.fans!.find((f) => f.id === 'hotend_fan')!, pf = S.fans!.find((f) => f.id === 'part_fan')!;
  // The plate stands up: its Y is the printer's Z, and its depth runs from the front backward.
  const shroud = plate(50, 98, 9, 17, [[0, hf.center[2] - 91, hf.radius + 0.9], [0, pf.center[2] - 91, pf.radius + 0.9]], 1.2).rotateX(Math.PI / 2).translate(127, 108.5, 91);
  add('toolhead', shroud, m.main, 'shroud');
  add('toolhead', plate(50, 98, 9, 4, [[0, hf.center[2] - 91, 9], [0, pf.center[2] - 91, 6]], 1.2).rotateX(Math.PI / 2).translate(127, 112.4, 91), m.accent, 'shroud back');
  add('toolhead', new THREE.CylinderGeometry(11.5, 12, 2.4, 6).rotateY(Math.PI / 6).translate(127, 90.8, 97.5), m.panel, 'logo badge');
  const grill: THREE.BufferGeometry[] = [];
  for (const f of [hf, pf]) for (let i = 0; i < 3; i++) grill.push(chamferBox(2 * f.radius + 3, 1.6, 1.8, 0.4).rotateY((i * Math.PI) / 3).translate(f.center[0], 92.6, f.center[2]));
  add('toolhead', join(grill), m.main);
  const fin: Point2[] = [[0, 46]]; for (let i = 0; i < 9; i++) { const z = 48 + i * 2.8; fin.push([5, z], [11, z], [11, z + 1.3], [5, z + 1.3]); } fin.push([5, 76], [0, 76]);
  add('toolhead', new MeshBuilder().lathe(fin, 40).build().translate(127, 131.1, 0), m.aluminum, 'heatsink');
  add('toolhead', new THREE.CylinderGeometry(1.6, 1.6, 14, 20).rotateX(Math.PI / 2).translate(127, 131.1, 43), m.steel);
  box('toolhead', 116, 138, 122, 140, 31.6, 41, m.copper, 1, 'heater_block');
  const tip: Point2[] = [[0, 26.92], [0.55, 26.92], [2.6, 29.2], [2.6, 29.8], [3.9, 29.8], [3.9, 32], [0, 32]];
  add('toolhead', new MeshBuilder().lathe(tip, 48).build().translate(127, 131.1, 0), m.brass, 'nozzle');
  for (const s of [-1, 1]) add('toolhead', chamferBox(9, 9, 20, 2).rotateX(-0.45).rotateY(s * 0.25).translate(127 + s * 16, 114, 42), m.main, s < 0 ? 'duct left' : 'duct right');
  // Extruder: its housing is open at the back so the gears show.
  const sun = S.wheels.find((w) => w.id === 'sun')!;
  box('toolhead', 104, 146, 131, 134, 106, 148, m.main, 1); box('toolhead', 104, 146, 144, 152, 106, 148, m.main, 1.2);
  const ring = gearOutline(72, 18, true);
  add('toolhead', new MeshBuilder().toothed(ring.outline, -4, 4, 22, ring.mean, -1).lathe([[22, 4], [22, -4]].reverse() as Point2[], 72).build().rotateX(Math.PI / 2).translate(sun.center[0], 158.2, sun.center[2]), m.accent, 'ring gear');
  motorCan(add, m, [sun.center[0], 183, sun.center[2]]);
  add('toolhead', new THREE.CylinderGeometry(2, 2, 34, 20).rotateX(Math.PI / 2).translate(127, 139, 165), m.panel);
  return root;
}

function motorCan(add: (b: string, g: THREE.BufferGeometry, m: THREE.Material, n?: string) => THREE.Mesh, m: Mats, c: V3): void {
  add('toolhead', new THREE.CylinderGeometry(17.8, 17.8, 17, 56).translate(c[0], c[1] - 8, c[2]), m.motor, 'extruder motor');
}
