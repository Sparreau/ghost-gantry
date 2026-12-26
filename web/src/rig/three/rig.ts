// The moving printer: a structure file, plus a CAD model if there is one, driven by the simulator's
// state. Anything the model lacks (belts always, wheels, fans, balls) is made here.
import * as THREE from 'three/webgpu';
import type { LiveState } from '../../live/history.ts';
import type { BeltState } from '../kinematics.ts';
import { Kinematics } from '../kinematics.ts';
import { TAU, across, applyInto, dot, fold, smoothstep, sub, unit, type Rigid } from '../math.ts';
import type { Structure, V3 } from '../structure.ts';
import { BeltMeshes, bakedRubber } from './belts.ts';
import { CarriageBalls } from './carriages.ts';
import { ChainMesh, type LinkLevels } from './chains.ts';
import { FanMesh } from './fans.ts';
import { DisplayPart, HotPart, LightPart, type HeatStyle } from './parts.ts';
import { groovePhase, rimBlur, wheelShape } from './wheels.ts';

export type Finish = 'steel' | 'aluminum' | 'brass' | 'shield' | 'black' | 'chain';
export interface RigOptions {
  /** Materials for the parts made here. Any left out get plain ones. */
  materials?: Partial<Record<Finish, THREE.Material>>;
  heat?: HeatStyle;
  /** Draw belt teeth and rail balls in full within this many mm of the camera. */
  near?: number;
}
export interface RigView {
  /** Simulated seconds since the last drawn frame: `live.playback.step`. Sets the blur. */
  step: number;
  camera?: THREE.Camera;
}
type State = Pick<LiveState, 'motors' | 'xyz' | 'gantry' | 'tap'> & Partial<Pick<LiveState, 'temps' | 'fanRun' | 'leds' | 'displays'>>;

interface WheelPart {
  body: THREE.Object3D; seat: THREE.Object3D; rotor: THREE.Object3D; meshes: THREE.Mesh[];
  /** Turn that puts a groove where the belt has a tooth in the CAD pose. */
  zero: number; repeats: number; last: number; sun: number; u: V3; v: V3;
}

const plain = (o: THREE.MeshStandardMaterialParameters, name: string) => { const m = new THREE.MeshStandardNodeMaterial(o); m.name = name; return m; };
export const plainMaterials = (): Record<Finish, THREE.MeshStandardNodeMaterial> => ({
  steel: plain({ color: 0xb8babd, metalness: 1, roughness: 0.28 }, 'steel'),
  aluminum: plain({ color: 0xc9cbce, metalness: 1, roughness: 0.42 }, 'aluminum'),
  brass: plain({ color: 0xd0a24c, metalness: 1, roughness: 0.32 }, 'brass'),
  shield: plain({ color: 0x8f9296, metalness: 1, roughness: 0.5 }, 'bearing shield'),
  black: plain({ color: 0x17181a, roughness: 0.55 }, 'black plastic'),
  chain: plain({ color: 0x1b1c1e, roughness: 0.6 }, 'chain'),
});

export class Rig {
  /** Add this to the scene. In meters with Y up, like glTF; the printer's X is X and its Z is Y. */
  readonly root = new THREE.Group();
  /** The printer's own axes in mm, inside `root`: X right, Y back, Z up, origin at the bed's corner. */
  readonly axes = new THREE.Group();
  readonly structure: Structure;
  readonly kinematics: Kinematics;
  readonly bodies = new Map<string, THREE.Group>();
  readonly lights: LightPart[] = [];
  readonly displays: DisplayPart[] = [];
  readonly fans: FanMesh[] = [];
  readonly chains: ChainMesh[] = [];
  heat: HeatStyle;
  /** Milliseconds the last update took. */
  cost = 0;

  private readonly near: number;
  private readonly materials: Record<Finish, THREE.Material>;
  private readonly belts: { group: THREE.Group; mesh: BeltMeshes }[] = [];
  private readonly wheels: WheelPart[] = [];
  private readonly shafts: { rotor: THREE.Object3D; made: THREE.Object3D }[] = [];
  private readonly balls: { part: CarriageBalls; rail: string; body: string }[] = [];
  private readonly hot: HotPart[] = [];
  private readonly eye = new THREE.Vector3();
  private readonly local = new THREE.Vector3();
  private readonly inverse = new THREE.Matrix4();

  constructor(structure: Structure, options: RigOptions = {}) {
    const S = this.structure = structure, k = this.kinematics = new Kinematics(structure);
    this.materials = { ...plainMaterials(), ...options.materials };
    this.heat = options.heat ?? 'shown'; this.near = options.near ?? 420;
    this.root.name = `rig:${S.printer}`; this.axes.name = 'printer axes, mm';
    this.axes.rotation.x = -Math.PI / 2; this.axes.scale.setScalar(0.001);
    this.root.add(this.axes);
    for (const b of S.bodies) {
      const g = new THREE.Group();
      g.name = `body:${b.id}`; g.matrixAutoUpdate = false;
      this.bodies.set(b.id, g); this.axes.add(g);
    }
    k.update(k.restState());

    const byBody = new Map<string, BeltState[]>();
    for (const b of k.belts) { const l = byBody.get(b.belt.body); if (l) l.push(b); else byBody.set(b.belt.body, [b]); }
    for (const [body, belts] of byBody) {
      const mesh = new BeltMeshes(belts, body), group = this.bodies.get(body)!;
      group.add(mesh.group); this.belts.push({ group, mesh });
    }
    S.wheels.forEach((_, i) => this.addWheel(i));
    this.setMesh();
    for (const m of S.motors) {
      const seat = this.seat(m.center, m.axis), rotor = new THREE.Group();
      // A D-shaped shaft, so its turning shows.
      const shape = new THREE.Shape(); shape.absarc(0, 0, 2.5, 0.6, TAU - 0.6, false); shape.closePath();
      const made = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: 32, bevelEnabled: false, curveSegments: 24 }), this.materials.steel);
      rotor.add(made); seat.add(rotor); this.bodies.get(m.body)!.add(seat);
      this.shafts.push({ rotor, made });
    }
    for (const c of S.carriages ?? []) {
      const rail = S.rails!.find((r) => r.id === c.rail)!, part = new CarriageBalls(c, rail, this.materials.steel);
      this.bodies.get(c.body)!.add(part.object); this.balls.push({ part, rail: rail.body, body: c.body });
    }
    for (const f of S.fans ?? []) {
      const seat = this.seat(f.center, f.axis), part = new FanMesh(f, this.materials.black, true);
      seat.add(part.rotor, part.disc); this.bodies.get(f.body)!.add(seat); this.fans.push(part);
    }
    for (const c of S.chains ?? []) { const part = new ChainMesh(c, this.materials.chain); this.axes.add(part.object); this.chains.push(part); }
    for (const l of S.lights ?? []) { const part = new LightPart(l, true); this.bodies.get(l.body)!.add(part.mesh); this.lights.push(part); }
    for (const d of S.displays ?? []) { const part = new DisplayPart(d); this.bodies.get(d.body)!.add(part.mesh); this.displays.push(part); }
    for (const h of S.hot ?? []) this.hot.push(new HotPart(h));
    this.update({ ...k.restState() } as State, { step: 0 });
    k.reset();
  }

  /** A holder at `center` whose Z runs along `axis`. */
  private seat(center: V3, axis: V3): THREE.Group {
    const g = new THREE.Group(), [u, v] = across(axis), n = unit(axis);
    g.matrixAutoUpdate = false;
    g.matrix.set(u[0], v[0], n[0], center[0], u[1], v[1], n[1], center[1], u[2], v[2], n[2], center[2], 0, 0, 0, 1);
    return g;
  }

  private addWheel(i: number): void {
    const S = this.structure, w = S.wheels[i], seat = this.seat(w.center, w.axis), rotor = new THREE.Group(), shape = wheelShape(w), [u, v] = across(w.axis);
    seat.name = `wheel:${w.id}`;
    const meshes: THREE.Mesh[] = [];
    for (const p of shape.spin) {
      const m = new THREE.Mesh(p.geometry, this.materials[p.finish]);
      m.castShadow = m.receiveShadow = true; rotor.add(m); if (p.geometry.morphAttributes.position) meshes.push(m);
    }
    for (const p of shape.still) { const m = new THREE.Mesh(p.geometry, this.materials[p.finish]); m.castShadow = m.receiveShadow = true; seat.add(m); }
    seat.add(rotor);
    const body = this.bodies.get(w.body)!;
    body.add(seat);
    this.wheels.push({ body, seat, rotor, meshes, zero: 0, repeats: shape.symmetry, last: NaN, sun: w.planet ? S.wheels.findIndex((q) => q.id === w.planet!.sun) : -1, u, v });
  }

  /** Turns wheels so that grooves take teeth and gears mesh, in the CAD pose. */
  private setMesh(): void {
    const S = this.structure, k = this.kinematics;
    for (const b of k.belts) b.path.touches.forEach((t, i) => {
      const w = b.wheels[i], p = b.belt.path[i];
      if (w < 0 || !('contact' in p) || p.contact !== 'teeth' || !S.wheels[w].teeth) return;
      const pitch = b.belt.pitch ?? 2, stretch = b.stretch;
      // The tooth nearest the middle of the arc, as an angle in the belt's plane.
      const middle = t.s + (t.wrap / 2) * Math.abs(t.r) - b.travel, tooth = Math.round(middle / (pitch * stretch)) * pitch * stretch + b.travel;
      const a = t.angle + (tooth - t.s) / t.r, c = Math.cos(a), s = Math.sin(a);
      const d: V3 = [b.u[0] * c + b.v[0] * s, b.u[1] * c + b.v[1] * s, b.u[2] * c + b.v[2] * s];
      this.wheels[w].zero = Math.atan2(dot(d, this.wheels[w].v), dot(d, this.wheels[w].u));
    });
    // A tooth of one gear goes between two teeth of the other, on the line between centers.
    const mesh = (i: number, o: number) => {
      const a = S.wheels[o], b = S.wheels[i], A = this.wheels[o], B = this.wheels[i], line = sub(b.center, a.center);
      const out = Math.atan2(dot(line, A.v), dot(line, A.u)), back = Math.atan2(-dot(line, B.v), -dot(line, B.u));
      const same = dot(a.axis, b.axis) > 0 ? 1 : -1;
      B.zero = back + (((out - A.zero) * a.teeth!) * same - Math.PI) / b.teeth!;
    };
    S.wheels.forEach((w, i) => { if (w.planet) mesh(i, S.wheels.findIndex((q) => q.id === w.planet!.sun)); });
    S.wheels.forEach((w, i) => { if (w.meshes_with) mesh(i, S.wheels.findIndex((q) => q.id === w.meshes_with)); });
  }

  /**
   * Moves the nodes of a loaded model into the rig. `model` is as GLTFLoader gives it (meters, Y
   * up), in the pose the structure names. Call it after the scene has given out materials. Nodes the
   * structure doesn't mention stay on the frame. Returns the names it couldn't find.
   */
  attachModel(model: THREE.Object3D): { moved: number; missing: string[] } {
    const S = this.structure, index = new Map<string, THREE.Object3D[]>(), depth = (o: THREE.Object3D) => { let d = 0; for (let p = o.parent; p; p = p.parent) d++; return d; };
    const put = (key: string | undefined, o: THREE.Object3D) => { if (!key) return; const l = index.get(key); if (l) { if (!l.includes(o)) l.push(o); } else index.set(key, [o]); };
    model.updateMatrixWorld(true);
    const called = (o: THREE.Object3D) => (o.userData.name ?? o.name).replace(/__lod\d+$/, '') as string;
    model.traverse((o) => {
      put(called(o), o); put(o.userData.cad_path, o);
      // Groups made by the import, such as "gantry/y_chain_end", because short names repeat.
      if (o.parent && !o.userData.cad_path && !/__lod\d+$/.test(o.userData.name ?? o.name)) put(`${called(o.parent)}/${called(o)}`, o);
    });

    const jobs: { node: THREE.Object3D; depth: number; go(o: THREE.Object3D): void }[] = [], missing: string[] = [];
    const want = (names: string[] | undefined, go: (o: THREE.Object3D) => void) => {
      for (const n of names ?? []) {
        let found = index.get(n);
        if (!found) { // a folder in the CAD tree that has no node of its own
          found = [...index].filter(([k2]) => k2.startsWith(`${n}/`)).flatMap(([, l]) => l);
          found = found.filter((o) => { for (let p = o.parent; p; p = p.parent) if (found!.includes(p)) return false; return true; });
        }
        if (!found.length) { missing.push(n); continue; }
        for (const node of found) jobs.push({ node, depth: depth(node), go });
      }
    };
    // Where the model sits in printer axes.
    const o = S.model?.origin ?? [0, 0, 0];
    const toPrinter = new THREE.Matrix4().makeTranslation(o[0], o[1], o[2]).multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2)).multiply(new THREE.Matrix4().makeScale(1000, 1000, 1000)).multiply(model.matrixWorld.clone().invert());
    const into = (parent: THREE.Object3D, seat?: THREE.Object3D) => (node: THREE.Object3D) => {
      const m = toPrinter.clone().multiply(node.matrixWorld);
      if (seat) m.premultiply(seat.matrix.clone().invert());
      parent.add(node); m.decompose(node.position, node.quaternion, node.scale); node.updateMatrix();
    };
    const hide = (...list: THREE.Object3D[]) => list.forEach((q) => { q.visible = false; });

    // First, so that a part of a group left out can still be used, if something below asks for it.
    want(S.model?.without, (node) => node.removeFromParent());
    for (const b of S.bodies) want(b.nodes, into(this.bodies.get(b.id)!));
    for (const r of S.rails ?? []) want(r.nodes, into(this.bodies.get(r.body)!));
    for (const b of S.belts) want(b.nodes, (node) => node.removeFromParent()); // drawn here instead
    this.chains.forEach(({ chain: c }, i) => {
      // Copied now, because every other part of the CAD's chain is about to go.
      if (c.kind === 'chain' && c.link_node) {
        const node = index.get(c.link_node)?.[0];
        if (node) this.useLink(this.chains[i], node, toPrinter); else missing.push(c.link_node);
      }
      want(c.nodes, (node) => node.removeFromParent());
    });
    (S.carriages ?? []).forEach((c, i) => { want(c.nodes, into(this.bodies.get(c.body)!)); if (c.ball_nodes) { want(c.ball_nodes, (node) => node.removeFromParent()); } void i; });
    S.wheels.forEach((w, i) => {
      if (!w.nodes) return;
      const part = this.wheels[i], fresh: THREE.Object3D[] = [];
      const old = [...part.seat.children.filter((q) => q !== part.rotor), ...part.rotor.children];
      want(w.nodes, (node) => { into(part.rotor, part.seat)(node); hide(...old); fresh.push(node); part.meshes = []; this.fitTeeth(i, fresh); });
    });
    S.motors.forEach((m, i) => { const s = this.shafts[i]; want(m.nodes, (node) => { into(s.rotor, s.rotor.parent!)(node); s.made.visible = false; }); });
    this.fans.forEach((f) => want(f.fan.nodes, (node) => { into(f.rotor, f.rotor.parent!)(node); f.useCad(node); }));
    this.lights.forEach((l) => want(l.light.nodes, (node) => { into(this.bodies.get(l.light.body)!)(node); l.useCad(node); }));
    this.displays.forEach((d) => want(d.display.nodes, (node) => { into(this.bodies.get(d.display.body)!)(node); }));
    this.hot.forEach((h) => want(h.hot.nodes, (node) => { into(this.bodies.get(h.hot.body)!)(node); h.use(node); }));

    // Deepest first, so a part inside an assembly goes to its own place before the assembly moves.
    jobs.sort((a, b) => b.depth - a.depth);
    for (const j of jobs) j.go(j.node);
    into(this.bodies.get('frame')!)(model);
    return { moved: jobs.length, missing };
  }

  /** Makes a chain out of copies of one CAD link, which must still be where the CAD has it. */
  private useLink(part: ChainMesh, node: THREE.Object3D, toPrinter: THREE.Matrix4): void {
    const levels: LinkLevels = [], c = part.chain, order = c.nodes?.indexOf(c.link_node!) ?? -1;
    const box = new THREE.Box3().setFromObject(node, true).applyMatrix4(toPrinter), mid = box.getCenter(new THREE.Vector3());
    this.kinematics.update(this.kinematics.restState()); part.update(this.kinematics);
    const back = part.frame(order >= 0 && c.nodes!.length === part.curve.count - 1 ? order : part.nearest([mid.x, mid.y, mid.z])).invert();
    node.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      let lod = 0;
      for (let p: THREE.Object3D | null = o; p && p !== node.parent; p = p.parent) { const m = /__lod(\d+)$/.exec(p.userData.name ?? p.name); if (m) { lod = Number(m[1]); break; } }
      (levels[lod] ??= []).push({ geometry: mesh.geometry, material: mesh.material, at: back.clone().multiply(toPrinter).multiply(mesh.matrixWorld) });
    });
    part.use(levels.filter(Boolean));
    this.kinematics.reset();
  }

  /** Lines a CAD wheel's teeth up with the belt, and gives it a blurred shape for high speed. */
  private fitTeeth(i: number, nodes: THREE.Object3D[]): void {
    const w = this.structure.wheels[i], part = this.wheels[i];
    if (!w.teeth || w.kind === 'gear') return;
    part.rotor.rotation.z = 0; part.rotor.updateMatrixWorld(true);
    const toWheel = part.rotor.matrixWorld.clone().invert(), all: number[] = [], found: { mesh: THREE.Mesh; p: Float32Array; n: Float32Array; m: THREE.Matrix4 }[] = [];
    for (const node of nodes) node.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || /__lod[1-9]/.test(mesh.name)) return;
      const m = toWheel.clone().multiply(mesh.matrixWorld), P = mesh.geometry.getAttribute('position'), N = mesh.geometry.getAttribute('normal');
      const p = new Float32Array(P.count * 3), n = new Float32Array(P.count * 3), q = new THREE.Vector3(), nm = new THREE.Matrix3().getNormalMatrix(m);
      for (let v = 0; v < P.count; v++) {
        q.fromBufferAttribute(P, v).applyMatrix4(m).toArray(p, v * 3);
        if (N) q.fromBufferAttribute(N, v).applyMatrix3(nm).normalize().toArray(n, v * 3);
      }
      for (const x of p) all.push(x);
      found.push({ mesh, p, n, m });
    });
    const pitch = TAU / w.teeth, at = groovePhase(all, w.teeth);
    // Turn it by less than half a tooth: the rest of the wheel stays as the CAD has it.
    part.zero = pitch * fold(((part.zero - at) / pitch) * TAU) / TAU;
    for (const f of found) {
      const b = rimBlur(f.p, f.n, w.teeth), back = f.m.clone().invert(), nb = new THREE.Matrix3().getNormalMatrix(back), q = new THREE.Vector3(), g = f.mesh.geometry.clone();
      for (let v = 0; v < b.position.length; v += 3) {
        q.fromArray(b.position, v).applyMatrix4(back).toArray(b.position, v);
        q.fromArray(b.normal, v).applyMatrix3(nb).normalize().toArray(b.normal, v);
      }
      g.morphAttributes.position = [new THREE.BufferAttribute(b.position, 3)]; g.morphAttributes.normal = [new THREE.BufferAttribute(b.normal, 3)]; g.morphTargetsRelative = false;
      f.mesh.geometry = g; f.mesh.updateMorphTargets(); part.meshes.push(f.mesh);
    }
  }

  /** The simulator introduced itself: its corner positions, and motor angles that start again. */
  hello(h: { corners?: [number, number][] }): void { this.kinematics.setCorners(h.corners); this.kinematics.reset(); }

  /** Switched off: cold, dark, and in the CAD's pose. Whatever the last simulator said is forgotten. */
  rest(): void {
    const k = this.kinematics; k.setCorners(null); k.reset();
    this.update({ ...k.restState(), temps: {}, fanRun: {}, leds: {}, displays: {} } as State, { step: 0 });
  }

  /** Moves everything. Call once per drawn frame, before rendering. */
  update(state: State, view: RigView): void {
    const t0 = performance.now(), k = this.kinematics, S = this.structure;
    k.update(state);
    // Paused, or somewhere else in time: nothing to smear.
    const jump = view.step === 0 || Math.abs(view.step) > 0.5;
    S.bodies.forEach((b, i) => { const g = this.bodies.get(b.id)!; if (setMatrix(g.matrix, k.bodies[i])) g.matrixWorldNeedsUpdate = true; });

    if (view.camera) {
      this.axes.updateWorldMatrix(true, false);
      this.eye.setFromMatrixPosition(view.camera.matrixWorld).applyMatrix4(this.inverse.copy(this.axes.matrixWorld).invert());
    }
    for (const b of this.belts) {
      b.mesh.update(jump);
      if (view.camera) b.mesh.detail(this.local.copy(this.eye).applyMatrix4(this.inverse.copy(b.group.matrix).invert()), this.near);
    }

    this.wheels.forEach((w, i) => {
      const a = k.wheelAngles[i];
      w.rotor.rotation.z = fold(a + w.zero);
      if (w.sun >= 0) {
        w.seat.matrixWorldNeedsUpdate = true;
        const c = S.wheels[i].center, s = S.wheels[w.sun].center, n = unit(S.wheels[i].axis), o = k.orbitAngles[i], cos = Math.cos(o), sin = Math.sin(o);
        const d = sub(c, s), along = dot(d, n), x = n[1] * d[2] - n[2] * d[1], y = n[2] * d[0] - n[0] * d[2], z = n[0] * d[1] - n[1] * d[0], e = w.seat.matrix.elements;
        e[12] = s[0] + d[0] * cos + x * sin + n[0] * along * (1 - cos); e[13] = s[1] + d[1] * cos + y * sin + n[1] * along * (1 - cos); e[14] = s[2] + d[2] * cos + z * sin + n[2] * along * (1 - cos);
      }
      if (w.repeats) {
        const moved = jump || Number.isNaN(w.last) ? 0 : (Math.abs(a - w.last) * w.repeats) / TAU, blur = smoothstep(0.25, 0.6, moved);
        for (const m of w.meshes) if (m.morphTargetInfluences) m.morphTargetInfluences[0] = blur;
      }
      w.last = a;
    });
    for (let i = 0; i < this.shafts.length; i++) this.shafts[i].rotor.rotation.z = fold(k.motorAngles[i]);

    for (const b of this.balls) {
      const B = k.body(b.body);
      applyInto(B, b.part.center, P);
      const near = !view.camera || (P[0] - this.eye.x) ** 2 + (P[1] - this.eye.y) ** 2 + (P[2] - this.eye.z) ** 2 < this.near * this.near;
      b.part.object.visible = near;
      if (!near) continue;
      const R = k.body(b.rail);
      // How far the block has moved along its rail.
      const x = P[0] - R[9], y = P[1] - R[10], z = P[2] - R[11], c = b.part.center, a = b.part.along;
      b.part.update((R[0] * x + R[3] * y + R[6] * z - c[0]) * a[0] + (R[1] * x + R[4] * y + R[7] * z - c[1]) * a[1] + (R[2] * x + R[5] * y + R[8] * z - c[2]) * a[2]);
    }
    for (const f of this.fans) f.update((state.fanRun?.[f.fan.stream ?? f.fan.id] ?? 0) * ((f.fan.max_rpm ?? 5000) / 60) * TAU, jump);
    for (const c of this.chains) { c.update(k); c.detail(view.camera ? this.eye : null, this.near); }
    if (state.leds) for (const l of this.lights) l.update(state.leds);
    if (state.displays) for (const d of this.displays) d.update(state.displays, state.leds ?? {});
    if (state.temps) for (const h of this.hot) h.update(state.temps, this.heat);
    this.cost = performance.now() - t0;
  }

  /** Belts as ordinary triangles, for photo mode. Add the result to the scene and hide the rig's own
   * (`showBelts(false)`) while the path tracer builds; undo both afterwards. */
  bakeBelts(): THREE.Group {
    const out = new THREE.Group();
    out.name = 'baked belts'; out.matrixAutoUpdate = false;
    this.root.updateWorldMatrix(true, true);
    for (const b of this.belts) {
      const m = new THREE.Mesh(b.mesh.bake(), bakedRubber());
      m.matrixAutoUpdate = false; m.matrix.copy(b.group.matrixWorld); out.add(m);
    }
    return out;
  }
  showBelts(on: boolean): void { for (const b of this.belts) b.mesh.group.visible = on; }

  /** Where a body is, for fixing a camera or a light to it. */
  body(id: string): THREE.Group | undefined { return this.bodies.get(id); }

  dispose(): void {
    this.root.removeFromParent();
    this.root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.geometry.dispose(); });
    for (const b of this.belts) b.mesh.material.dispose();
  }
}
const P: V3 = [0, 0, 0];

/** False if nothing changed, so a still body's many parts needn't be worked out again. */
function setMatrix(m: THREE.Matrix4, r: Rigid): boolean {
  const e = m.elements;
  if (e[12] === r[9] && e[13] === r[10] && e[14] === r[11] && e[0] === r[0] && e[4] === r[1] && e[8] === r[2] && e[9] === r[5] && e[10] === r[8]) return false;
  m.set(r[0], r[1], r[2], r[9], r[3], r[4], r[5], r[10], r[6], r[7], r[8], r[11], 0, 0, 0, 1);
  return true;
}
