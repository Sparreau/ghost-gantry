// The filament changer beside the printer: its lanes, spools and tubes, moved and colored by simd's
// frames. Its parts are drawn in the printer's batches, so pointing at them works like everywhere else.
//
//   const changer = new Changer(model, parts, shape); scene.add(changer.stand);   // meters, Y up, on the bench
//   each drawn frame: changer.update(state.changer, state.motors, state.leds);
import * as THREE from 'three/webgpu';
import { T } from '../tsl.ts';
import { pixelSpan } from '../materials/noise.ts';
import type { ChangerFrame, RGBW } from '../live/protocol.ts';
import type { Part } from '../model/types.ts';
import type { Batches } from '../app/batches.ts';
import { ChainMesh } from '../rig/three/chains.ts';
import type { Kinematics } from '../rig/kinematics.ts';
import { rigid } from '../rig/math.ts';
import type { V3 } from '../rig/structure.ts';
import { LaneTurns, turnAbout, windingRadius, type ChangerShape, type Turning } from './turns.ts';

export * from './turns.ts';

/** A lane's motor and lights in simd's frames: Happy Hare's names for them. */
export const motorName = (lane: number) => (lane ? `unit0_gear_${lane}` : 'unit0_gear');
const buttonLight = (lane: number) => `_unit0_gate${lane}_leds`;

/** Where it stands: on the bench to the printer's right, its back to the wall, on the cutting mat. */
const PLACE = new THREE.Vector3(0.326, 0.0095, -0.1);
/** The ten tubes meet here, on the pegboard behind the middle of the row. In the scene, like PLACE. */
const MEET = new THREE.Vector3(0.7766, 0.505, -0.366);
/** Where the tube to the printer leaves there, and which way, in the printer's axes: out from the wall, so
 * that however long it is, it bows out in front of the shelf and not through it. */
const OUT = new THREE.Vector3(0, 0.032, 0.012), LEAVE: V3 = [0.2, -1, 0.2];
/** On boards nobody can see, or lost behind the lids: most of the parts, and none of the picture. */
const LEAVE_OUT = /CONN-TH|Contacts|^JST|WAGO|^Board~|^Plunger|^Switch Body|stand-off|^Plain washer/i;
const PTFE = new THREE.Color(0.74, 0.74, 0.71);
const ROUND = 10;
/** A full 1 kg spool, and how far past its lane's gears the filament waits, mm: as `simd` starts. */
const SPOOL_MM = 330_000, WAITS = 14;

interface Moving { meshes: THREE.Mesh[]; shape: Turning }
interface Lane { turns: LaneTurns; moving: Moving[]; spool: Spool; button: THREE.Mesh | null; was: string; lit: string; angles: number[] }
/** `body`: its flanges and hub. `radius`: how far out the winding goes, m, or null when there's no spool. */
interface Spool { center: THREE.Vector3; body: THREE.Mesh[]; winding: THREE.Mesh; angle: number; radius: number | null }
/** A tube's vertices, a ring at a time, with how far its ends are from the nozzle along the filament's path, mm. */
interface Tube { mesh: THREE.Mesh; rings: number; from: number; to: number; lane: number | null; was: string }
/** The tube to the printer, which gets longer as the toolhead comes closer: its other part slides through
 * the grommet in the printer's side. `least`: its length when the toolhead is as far away as it gets. */
interface Outside { mesh: ChainMesh; inside: ChainMesh; least: number; was: number; still: boolean; tubes: [Tube, Tube] }
const STILL = { body: () => rigid() } as unknown as Kinematics;

export class Changer {
  readonly stand = new THREE.Group();
  readonly parts: Part[] = [];
  private lanes: Lane[] = [];
  private tubes: Tube[] = [];
  private readonly fixed = new THREE.Group();
  private readonly shape: ChangerShape;

  /** Is this part worth drawing? */
  static shows(p: Part) { return !LEAVE_OUT.test(p.name); }

  /** What's in the lanes, by the last word there was of it. */
  private lanesNow: ChangerFrame['lanes'];

  /** `parts`: those of the model that `shows` picks. `spools`: the colors in the lanes while no simulator says. */
  constructor(model: THREE.Group, parts: Part[], shape: ChangerShape, private spools: string[]) {
    this.shape = shape; this.lanesNow = this.atRest();
    this.stand.name = 'changer'; this.stand.add(model); this.stand.updateMatrixWorld(true);
    const laneOf = (p: Part) => shape.lanes.findIndex((l) => p.group.split('/').includes(l.group));
    const buttons = new Map<number, THREE.Mesh>();
    for (const p of parts) {
      if (p.name.startsWith(shape.lanes[0].spool.part)) continue;   // it has spools of its own
      if (/Button_Diffuser/.test(p.name)) { const lane = laneOf(p), b = glowing(p.meshes[0], lane); buttons.set(lane, b); this.stand.add(b); continue; }
      this.parts.push(p);
    }
    const shapes = spoolShapes(shape.lanes[0].spool);
    this.lanes = shape.lanes.map((lane, i) => {
      const moving = [lane.gear, ...lane.rollers].map((t) => ({ shape: t, meshes: this.parts.filter((p) => laneOf(p) === i && p.name.startsWith(t.part) && around(p, t)).flatMap((p) => p.meshes) }));
      const spool = makeSpool(lane.spool, shapes); this.stand.add(...spool.body, spool.winding);
      return { turns: new LaneTurns(lane), moving, spool, button: buttons.get(i) ?? null, was: '', lit: '', angles: [] };
    });
    model.removeFromParent();
    this.stand.add(this.fixed);
  }

  private atRest(): ChangerFrame['lanes'] {
    const { lanes, lane_pitch, tubes: t } = this.shape, middle = (lanes.length - 1) / 2;
    return lanes.map((_, i) => {
      const color = this.spools[i]; if (!color) return { tip: null, slipped: 0 };
      return { color, left: SPOOL_MM, slipped: 0, tip: t.gears_to_nozzle + t.shared + t.lane + lane_pitch * Math.abs(i - middle) - WAITS };
    });
  }
  /** Switched off: its spools as they are when it's switched on, and no lights. */
  rest() { this.lanesNow = this.atRest(); this.update(null, {}, {}); }

  /** Has its parts drawn. What turns is apart from the rest, so little has to be sent when it does. */
  batch(batches: Batches) {
    this.stand.updateMatrixWorld(true);
    const moving = new Set(this.lanes.flatMap((l) => l.moving.flatMap((m) => m.meshes)));
    batches.add(this.stand, this.parts.flatMap((p) => p.meshes).filter((m) => !moving.has(m)), 3, this.stand);
    batches.add(this.stand, [...moving], 3, this.stand);
    const spools = this.lanes.flatMap((l) => [...l.spool.body, l.spool.winding]); batches.add(this.stand, spools, 0, this.stand);
    for (const m of spools) batches.setHidden(m, true);   // until it's known what's on them
    batches.add(this.stand, this.lanes.flatMap((l) => l.button ?? []), 0, this.stand);
    this.batches = batches;
  }
  private batches: Batches | null = null;

  private outside: Outside | null = null;

  /** Puts it on the bench and lays its tubes: from each lane to the wall, and from there to the printer's
   * own tube, `inside`. `axes`: the printer's axes in the scene. */
  install(axes: THREE.Matrix4, inside: ChainMesh | undefined) {
    this.stand.position.copy(PLACE); this.stand.updateMatrixWorld(true);
    const here = (v: THREE.Vector3) => v.clone().sub(PLACE), { tubes, lanes, lane_pitch } = this.shape, met = tubes.gears_to_nozzle + tubes.shared;
    const material = tubeMaterial(), still: THREE.Mesh[] = [];
    const lay = (curve: THREE.Curve<THREE.Vector3>, steps: number, from: number, to: number, lane: number | null) => {
      const g = whole(new THREE.TubeGeometry(curve, steps, 0.002, ROUND, false)), m = new THREE.Mesh(g, material);
      m.name = lane === null ? 'tube to the printer' : `tube of lane ${lane + 1}`; m.castShadow = m.receiveShadow = true; m.layers.enable(1);
      this.fixed.add(m); still.push(m); return this.follow(m, steps + 1, from, to, lane);
    };
    const middle = (lanes.length - 1) / 2;
    lanes.forEach((l, i) => {
      const [x, y, z] = l.filament[1], a = new THREE.Vector3(x / 1000, z / 1000, -y / 1000 - 0.012), b = here(MEET); b.x += (i - middle) * 0.0085;
      const back = b.z + 0.004 * Math.abs(i - middle) * 0, c = new THREE.CurvePath<THREE.Vector3>();
      const out = new THREE.Vector3(a.x, a.y, back + 0.05), up = new THREE.Vector3(a.x, a.y + 0.055, back);
      c.add(new THREE.LineCurve3(a, out)); c.add(new THREE.CubicBezierCurve3(out, new THREE.Vector3(a.x, a.y, back + 0.012), new THREE.Vector3(a.x, a.y + 0.02, back), up));
      c.add(new THREE.CubicBezierCurve3(up, new THREE.Vector3(up.x, up.y + 0.20, back), new THREE.Vector3(b.x, b.y - 0.14, back), b));
      lay(c, 72, met + tubes.lane + lane_pitch * Math.abs(i - middle), met, i);
    });
    const block = junction(here(MEET), lanes.length * 0.0085 + 0.012); this.fixed.add(block); still.push(block);
    if (inside) still.push(...this.lead(axes, inside, material));
    this.stand.updateMatrixWorld(true); this.batches?.add(this.fixed, still, 0, this.stand);
    this.rest();   // it's drawn before a simulator has said anything, and there may be none
  }

  /** Lays the tube to the printer. Returns the fittings at its ends. */
  private lead(axes: THREE.Matrix4, inside: ChainMesh, material: THREE.Material): THREE.Mesh[] {
    const { tubes } = this.shape, met = tubes.gears_to_nozzle + tubes.shared;
    const start = MEET.clone().add(OUT).applyMatrix4(axes.clone().invert()).toArray() as V3, end = inside.chain.from, out = end.dir.map((v) => -v) as V3;
    const least = 1.2 * Math.hypot(...start.map((v, i) => v - end.at[i]));   // any shorter, and it bends too tightly
    const mesh = new ChainMesh({ id: 'filament_tube_outside', kind: 'tube', from: { body: 'frame', at: start, dir: LEAVE }, to: { body: 'frame', at: end.at, dir: out }, length: least, width: inside.chain.width }, material, 96);
    const place = new THREE.Group(); place.applyMatrix4(axes); place.position.sub(PLACE); const fittings = [...grommet(end.at, out), fitting(start, LEAVE, 7, 2)]; place.add(mesh.object, ...fittings); this.fixed.add(place);
    mesh.object.name = 'tube to the printer'; mesh.object.layers.enable(1);
    const own = tubeMaterial(), drawn = inside.object as THREE.Mesh; own.positionNode = (drawn.material as THREE.MeshPhysicalNodeMaterial).positionNode; drawn.material = own;
    const paint = (c: ChainMesh, from: number, to: number) => { const m = c.object as THREE.Mesh; whole(m.geometry); return this.follow(m, c.curve.count, from, to, null); };
    this.outside = { mesh, inside, least, was: 0, still: false, tubes: [paint(mesh, met, met), paint(inside, met, tubes.gears_to_nozzle)] };
    this.slide(); return fittings;
  }

  /** What isn't inside the printer is outside. Returns whether it moved. */
  private slide(): boolean {
    const o = this.outside; if (!o) return false;
    const length = o.least + Math.max(0, o.inside.chain.length - o.inside.length), moved = Math.abs(length - o.was) > 0.02;
    if (!moved && o.still) return false;
    // Once more after it stops, so that it doesn't look as if it were still moving.
    o.still = !moved; if (moved) o.was = length;
    o.mesh.reach = o.was; o.mesh.update(STILL);
    const { gears_to_nozzle, shared } = this.shape.tubes, between = gears_to_nozzle + shared * (o.inside.length / (o.was + o.inside.length));
    o.tubes[0].to = o.tubes[1].from = between;
    return moved;
  }

  private follow(mesh: THREE.Mesh, rings: number, from: number, to: number, lane: number | null) {
    const t: Tube = { mesh, rings, from, to, lane, was: '' }; this.tubes.push(t); this.paint(t, 0, null); return t;
  }

  /** Shows filament in a tube's first `full` rings. */
  private paint(t: Tube, filled: number, color: THREE.Color | null) {
    const c = t.mesh.geometry.getAttribute('color') as THREE.BufferAttribute, sides = c.count / t.rings;
    for (let i = 0; i < t.rings; i++) {
      const full = color && i < filled, r = full ? PTFE.r * 0.16 + color.r * 0.84 : PTFE.r, g = full ? PTFE.g * 0.16 + color.g * 0.84 : PTFE.g, b = full ? PTFE.b * 0.16 + color.b * 0.84 : PTFE.b;
      for (let j = 0; j < sides; j++) c.setXYZW(i * sides + j, r, g, b, 1);
    }
    c.needsUpdate = true; this.batches?.repaint(t.mesh);
  }

  /** Turns a spool, fills it and shows it, or takes it away. */
  private spin(s: Spool, angle: number, radius: number | null): boolean {
    if (s.angle === angle && s.radius === radius) return false;
    if ((s.radius === null) !== (radius === null)) for (const m of [...s.body, s.winding]) this.batches?.setHidden(m, radius === null);
    s.angle = angle; s.radius = radius; if (radius === null) return true;
    matrix.makeRotationX(angle).setPosition(s.center); back.makeTranslation(-s.center.x, -s.center.y, -s.center.z);
    for (const m of s.body) this.batches?.move(m, by.multiplyMatrices(matrix, back));
    this.batches?.move(s.winding, by.copy(matrix).scale(size.set(1, radius, radius)).multiply(back));
    return true;
  }

  /** The tubes in the room end at the printer standing up, so they go when it's laid on its back. */
  set standing(on: boolean) { this.fixed.visible = on; }

  /** What changed in the picture: something moved, or a button's light did. Happy Hare has one breathe all the time. */
  update(state: ChangerFrame | null, motors: Record<string, number>, leds: Record<string, RGBW[]>): 'moved' | 'light' | null {
    let changed = this.slide(), lit = false; const now = this.lanesNow = state?.lanes ?? this.lanesNow;
    this.lanes.forEach((lane, i) => {
      const s = now[i], { turns } = lane;
      turns.update(s && { ...s, tip: s.tip, left: s.left, slipped: s.slipped }, motors[motorName(i)]);
      [turns.gear, ...turns.rollers].forEach((angle, k) => {
        if (lane.angles[k] === angle) return; lane.angles[k] = angle;
        const { meshes, shape } = lane.moving[k]; matrix.fromArray(turnAbout(shape.center, shape.axis, angle));
        for (const m of meshes) this.batches?.move(m, matrix);
        changed = true;
      });
      const left = s?.left, light = leds[buttonLight(i)]?.[0], key = `${s?.color}`;
      if (this.spin(lane.spool, turns.spool, left === undefined ? null : windingRadius(this.shape.lanes[i].spool, 200 * Math.round(left / 200)) / 1000)) changed = true;
      if (lane.button && `${light}` !== lane.lit) { lane.lit = `${light}`; lit = true; shine(i, light); }
      if (key === lane.was) return; lane.was = key; changed = true;
      tint(lane.spool.winding.geometry, ink.set(s?.color ?? '#888888')); this.batches?.repaint(lane.spool.winding);
    });
    // The lane whose filament has gone furthest has the shared tube. They can't both be in there.
    let ahead = -1; now.forEach((l, i) => { if (l.tip !== null && (ahead < 0 || l.tip < now[ahead].tip!)) ahead = i; });
    for (const t of this.tubes) {
      const s = now[t.lane ?? ahead], tip = s?.tip ?? Infinity;
      const filled = tip > t.from ? 0 : tip <= t.to ? t.rings : 1 + Math.floor(((t.from - tip) / (t.from - t.to)) * (t.rings - 1)), key = `${filled} ${s?.color}`;
      if (key === t.was) continue; t.was = key; changed = true;
      this.paint(t, filled, s?.color ? ink.set(s.color) : null);
    }
    return changed ? 'moved' : lit ? 'light' : null;
  }
}

const matrix = new THREE.Matrix4(), by = new THREE.Matrix4(), back = new THREE.Matrix4(), size = new THREE.Vector3(), ink = new THREE.Color();

/** Is this part around that axis? A lane has several rollers of one name. */
function around(p: Part, t: Turning) {
  const at = [t.center[0] / 1000, t.center[2] / 1000, -t.center[1] / 1000];
  return p.center.toArray().every((c, i) => Math.abs(c - at[i]) <= p.size.getComponent(i) / 2);
}

function tint(g: THREE.BufferGeometry, c: THREE.Color) {
  const a = g.getAttribute('color') as THREE.BufferAttribute; for (let i = 0; i < a.count; i++) a.setXYZW(i, c.r, c.g, c.b, 1); a.needsUpdate = true;
}
/** Gives a shape all that the shapes in a batch must have. */
function whole(g: THREE.BufferGeometry) {
  const n = g.attributes.position.count; if (!g.index) g.setIndex(Array.from({ length: n }, (_, i) => i));
  for (const [k, size, fill] of [['uv', 2, 0], ['uv1', 2, 0], ['color', 4, 1]] as const) if (!g.attributes[k]) g.setAttribute(k, new THREE.BufferAttribute(new Float32Array(n * size).fill(fill), size));
  return g;
}
const own = <K extends string>(make: () => Record<K, THREE.Material>) => { let kept: Record<K, THREE.Material> | null = null; return () => (kept ??= make()); };
const dye = () => T.attribute('color', 'vec4').rgb;

/** Kept for good, like all materials here: another one would mean another shader. */
const materials = own(() => {
  const plastic = new THREE.MeshPhysicalNodeMaterial(); plastic.name = 'spool'; plastic.color.setRGB(0.035, 0.035, 0.038); plastic.roughness = 0.38;
  const winding = new THREE.MeshPhysicalNodeMaterial(); winding.name = 'winding'; winding.roughness = 0.36;
  // Turns of 1.75 mm filament side by side, until they're too small to see.
  const row = T.positionGeometry.x.mul(1000 / 1.75), across = T.fract(row).sub(0.5).mul(2), groove = across.mul(across).mul(across).mul(across);
  winding.colorNode = T.vec4(dye().mul(T.mix(T.float(1).sub(groove.mul(0.6)), T.float(0.88), T.smoothstep(0.25, 0.7, pixelSpan(row)))), 1);
  const glow = new THREE.MeshPhysicalNodeMaterial(); glow.name = 'lane button'; glow.color.setRGB(0.09, 0.09, 0.09); glow.roughness = 0.45; (glow as any).emissiveNode = T.texture(lights).rgb.mul(1.7);
  const block = new THREE.MeshPhysicalNodeMaterial(); block.name = 'tube junction'; block.color.setRGB(0.012, 0.012, 0.013); block.roughness = 0.5;
  return { plastic, winding, glow, block };
});
function tubeMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial(); m.name = 'filament tube'; m.roughness = 0.34; m.colorNode = T.vec4(dye(), 1); return m;
}

/** The color of each lane's button light, a pixel each: they breathe, so they change all the time. */
const lights = new THREE.DataTexture(new Uint8Array(16 * 4), 16, 1); lights.needsUpdate = true;
function shine(lane: number, light: RGBW | undefined) {
  const at = lane * 4, [r, g, b, w] = light ?? [0, 0, 0, 0]; lights.image.data!.set([r, g, b].map((v) => Math.min(255, v + w)), at); lights.needsUpdate = true;
}
/** The button's window, lit by its lights. */
function glowing(from: THREE.Mesh, lane: number) {
  const g = new THREE.BufferGeometry(), all = (from.userData.levels ?? [from.geometry]) as THREE.BufferGeometry[], shape = all[Math.min(2, all.length - 1)], n = shape.attributes.position.count;
  for (const k of ['position', 'normal']) g.setAttribute(k, shape.attributes[k]); g.setIndex(shape.index);
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2).map((_, i) => (i % 2 ? 0.5 : (lane + 0.5) / 16)), 2)); shine(lane, undefined);
  const m = new THREE.Mesh(whole(g), materials().glow); m.name = 'lane button'; from.updateWorldMatrix(true, false); from.matrixWorld.decompose(m.position, m.quaternion, m.scale);
  return m;
}

type SpoolShape = Turning & { hub_radius: number; width: number };
/** The shapes all spools share: a flange you can see the winding through, and the hub. */
function spoolShapes(s: SpoolShape) {
  const R = s.radius / 1000, hub = s.hub_radius / 1000, thick = 0.003;
  const face = new THREE.Shape().absarc(0, 0, R - 0.0004, 0, 2 * Math.PI, false) as THREE.Shape;
  face.holes.push(new THREE.Path().absarc(0, 0, 0.026, 0, 2 * Math.PI, true) as THREE.Path);
  for (let i = 0; i < 6; i++) { const a = (i / 6) * 2 * Math.PI; face.holes.push(new THREE.Path().absarc(Math.cos(a) * 0.073, Math.sin(a) * 0.073, 0.0155, 0, 2 * Math.PI, true) as THREE.Path); }
  const flange = new THREE.ExtrudeGeometry(face, { depth: thick - 0.0008, bevelEnabled: true, bevelSize: 0.0004, bevelThickness: 0.0004, bevelSegments: 2, curveSegments: 40 }).rotateY(Math.PI / 2);
  return { thick, flange: whole(flange), core: whole(new THREE.CylinderGeometry(hub, hub, s.width / 1000 - thick, 72, 1, true).rotateZ(Math.PI / 2)) };
}
/** A spool on its side, turning about X. Its winding is one meter in radius until it's scaled. */
function makeSpool(s: SpoolShape, { thick, flange, core }: ReturnType<typeof spoolShapes>): Spool {
  const [x, y, z] = s.center, center = new THREE.Vector3(x / 1000, z / 1000, -y / 1000), half = s.width / 2000;
  const make = (g: THREE.BufferGeometry, m: THREE.Material, off = 0) => { const o = new THREE.Mesh(g, m); o.name = m.name; o.position.copy(center); o.position.x += off; o.castShadow = o.receiveShadow = true; return o; };
  const winding = whole(new THREE.CylinderGeometry(1, 1, 2 * (half - thick) - 0.0006, 96, 1).rotateZ(Math.PI / 2));
  return { center, body: [make(flange, materials().plastic, -half), make(flange, materials().plastic, half - thick), make(core, materials().plastic)], winding: make(winding, materials().winding), angle: 0, radius: null };
}

/** A ring round a tube, turned from `outline`: radius and distance along `dir`, mm, in the printer's axes. */
function ring(at: V3, dir: V3, outline: [number, number][]) {
  const m = new THREE.Mesh(whole(new THREE.LatheGeometry(outline.map(([r, y]) => new THREE.Vector2(r, y)), 48)), materials().block);
  m.name = 'tube fitting'; m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(...dir).normalize()); m.position.set(...at);
  m.castShadow = m.receiveShadow = true; m.layers.enable(1); return m;
}
/** What a tube goes into, from `back` mm before `at` to `on` mm past it. */
const fitting = (at: V3, dir: V3, back: number, on: number) => ring(at, dir, [[2.1, -back], [5.2, -back], [5.2, on - 0.8], [4.4, on], [2.1, on], [2.1, -back]]);
/** The hole in the printer's side that the tube slides through, with its flange on the panel. */
const grommet = (at: V3, dir: V3) => [fitting(at, dir, 9, 11), ring(at, [1, 0, 0], [[4, 1.6], [9.4, 1.6], [10, 2.2], [10, 3.6], [9.2, 4.4], [4, 4.4]])];

/** Where the lanes' tubes become one. A plain stand-in for the EMU's printed combiner. */
function junction(at: THREE.Vector3, wide: number) {
  const w = wide / 2, s = new THREE.Shape([[-w, 0], [w, 0], [w, 0.012], [0.009, 0.05], [-0.009, 0.05], [-w, 0.012]].map(([x, y]) => new THREE.Vector2(x, y)));
  const g = whole(new THREE.ExtrudeGeometry(s, { depth: 0.014, bevelEnabled: true, bevelSize: 0.0012, bevelThickness: 0.0012, bevelSegments: 3 }));
  const m = new THREE.Mesh(g, materials().block); m.name = 'tube junction'; m.position.copy(at); m.position.z -= 0.007; m.castShadow = m.receiveShadow = true; m.layers.enable(1);
  return m;
}
