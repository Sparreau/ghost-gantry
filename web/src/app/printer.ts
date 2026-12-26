// The whole printer: its models in our materials, hung on the rig, drawn in batches that ride on the
// rig's moving bodies.
import * as THREE from 'three/webgpu';
import { loadGlb, needModels, splitParts } from '../model/load';
import { VORON_TABLE } from '../model/voron';
import { assignMaterials, type MaterialSet } from '../materials/assign';
import { edgesDone } from '../materials/edges';
import type { Part } from '../model/types';
import { Rig, type Structure } from '../rig/index.ts';
import { Batches, CASTERS } from './batches';
import { Changer, type ChangerShape } from '../changer/index.ts';

/** Bodies the camera gets close to. Their shadows need better shapes than the frame's. */
const CLOSE = new Set(['toolhead', 'x_carriage']);

/** Metal and plastic for what the rig makes itself: belts' wheels, rail balls, shafts, fan hubs. */
let kept: ReturnType<typeof make> | null = null;
const made = () => (kept ??= make());
const make = () => {
  const m = (name: string, color: [number, number, number], metalness: number, roughness: number) => {
    const o = new THREE.MeshPhysicalNodeMaterial(); o.name = name; o.color.setRGB(...color); o.metalness = metalness; o.roughness = roughness; return o;
  };
  return {
    steel: m('made: steel', [0.58, 0.57, 0.55], 1, 0.2), aluminum: m('made: aluminum', [0.83, 0.84, 0.85], 1, 0.36), brass: m('made: brass', [0.80, 0.55, 0.23], 1, 0.28),
    shield: m('made: shield', [0.5, 0.5, 0.5], 1, 0.4), black: m('made: black', [0.021, 0.021, 0.022], 0, 0.4), chain: m('made: chain', [0.024, 0.024, 0.025], 0, 0.46),
  };
};

export class Printer {
  readonly parts: Part[] = [];
  readonly rig: Rig;
  readonly batches: Batches;
  /** Everything of the printer. Stand it on the bench by moving this. */
  readonly root = new THREE.Group();
  /** Parts by the rig body they move with. */
  readonly bodyOf = new Map<Part, string>();
  readonly missing: string[];
  /** The parts of the printer itself, without what stands beside it. */
  readonly own: Part[];
  /** The filament changer that stands beside it, if it has one. */
  changer: Changer | null = null;
  /** The printer in its own frame, meters, Y up: the bed's front left corner is the origin. */
  readonly bounds = new THREE.Box3();

  private constructor(readonly structure: Structure, model: THREE.Group, parts: Part[]) {
    this.parts = parts;
    model.traverse((o) => { o.userData.fromModel = true; });
    this.rig = new Rig(structure, { materials: made(), heat: 'real' });
    this.missing = this.rig.attachModel(model).missing;
    this.root.name = 'printer'; this.root.add(this.rig.root);
    for (const l of this.rig.lights) l.mesh.visible = false;   // the scene lights these itself
    this.root.updateMatrixWorld(true);

    // The rig threw away the CAD's belts and chain links, and made links of its own from one of them.
    const holds = new Map<THREE.Object3D, string>([...this.rig.bodies].map(([id, g]) => [g, id]));
    const riders = new Map<string, THREE.Mesh[]>();
    // A part between a body and which the rig put something of its own turns with that.
    const spinning = (o: THREE.Object3D) => { for (let p = o.parent; p && !holds.has(p); p = p.parent) if (!p.userData.fromModel) return true; return false; };
    this.parts = parts.filter((p) => {
      const m = p.meshes[0]; let at: THREE.Object3D | null = m; while (at && !holds.has(at)) at = at.parent;
      if (!at) return false;
      this.bodyOf.set(p, holds.get(at)!);
      return true;
    });
    this.own = [...this.parts];
    const box = new THREE.Box3();
    for (const p of this.parts) {
      const body = this.bodyOf.get(p)!, whole = new THREE.Box3();
      for (const m of p.meshes) {
        box.copy(m.geometry.boundingBox ?? (m.geometry.computeBoundingBox(), m.geometry.boundingBox!)).applyMatrix4(m.matrixWorld); whole.union(box);
        // For patterns that must not change as the part moves.
        m.userData.place = new THREE.Vector3().setFromMatrixPosition(m.matrixWorld);
        if (spinning(m)) { m.layers.enable(CASTERS); continue; }
        const l = riders.get(body); if (l) l.push(m); else riders.set(body, [m]);
      }
      whole.getCenter(p.center); whole.getSize(p.size); this.bounds.union(whole);
    }
    this.batches = new Batches(this.rig.root);
    for (const [id, meshes] of riders) this.batches.add(this.rig.bodies.get(id)!, meshes, CLOSE.has(id) ? 2 : 3);
    // The CAD's groups are empty now, more than a thousand of them, and every frame would visit them all.
    const empty: THREE.Object3D[] = [], holdsAny = (o: THREE.Object3D): boolean => {
      const full = o.children.map(holdsAny).includes(true) || (o as THREE.Mesh).isMesh || !o.userData.fromModel; if (!full) empty.push(o); return full;
    };
    holdsAny(this.rig.root); for (const o of empty) o.removeFromParent();
    // What the rig draws itself casts shadows too.
    this.rig.root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && m.castShadow && m.layers.mask === 1 && !this.batches.has(m) && !(m as any).isBatchedMesh) m.layers.enable(CASTERS); });
  }

  /** `changer`: the filament changer beside it, a folder in catalog/. `spools`: the colors in its lanes. */
  static async load(name: string, materials: MaterialSet, say: (text: string) => void, { changer, spools = [] }: { changer?: string; spools?: string[] } = {}): Promise<Printer> {
    const answer = await fetch(`/catalog/${encodeURIComponent(name)}/structure.json`);
    if (!answer.ok) throw new Error(`there is no catalog/${name}/structure.json`);
    const structure = await answer.json() as Structure;
    // These would get plain copies of our materials: the logo's window lights up on its own here, and
    // metal at printing temperature looks no different from cold metal.
    for (const l of [...structure.lights ?? [], ...structure.hot ?? []]) delete l.nodes;
    const files = structure.model?.files ?? [];
    const beside = changer ? await fetch(`/catalog/${changer}/changer.json`).then((r) => r.json() as Promise<ChangerShape>) : null;
    await needModels([...files, ...(beside ? [beside.model] : [])]);
    say('Loading the printer');
    const loaded = await Promise.all([...files, ...(beside ? [beside.model] : [])].map((f) => loadGlb(`/local/models/${f}`)));
    say('Preparing the parts');
    const model = new THREE.Group(), parts: Part[] = [], apart = beside ? loaded.pop()! : null;
    const links = new Set((structure.chains ?? []).map((c) => c.link_node).filter(Boolean));
    files.forEach((f, i) => { const [x, y, z] = structure.model?.place?.[f] ?? [0, 0, 0]; loaded[i].position.set(x / 1000, z / 1000, -y / 1000); });
    const besides: Part[] = [];
    for (const root of [...loaded, ...(apart ? [apart] : [])]) {
      const m = splitParts(root); if (root === apart) m.parts = m.parts.filter((p) => Changer.shows(p));
      assignMaterials(m.parts, root, VORON_TABLE, materials, root === apart);
      for (const p of m.parts) if (!links.has(p.cadPath) && !links.has(p.name)) for (const l of p.lower.values()) for (const q of l) q.removeFromParent();
      if (root === apart) besides.push(...m.parts); else { model.add(root); parts.push(...m.parts); }
      await new Promise((r) => setTimeout(r));   // let the page say where it is
    }
    await edgesDone();
    const printer = new Printer(structure, model, parts);
    if (apart) printer.hang(new Changer(apart, besides, beside!, spools));
    return printer;
  }

  private hang(changer: Changer) {
    this.changer = changer; changer.batch(this.batches);
    for (const p of changer.parts) { this.parts.push(p); this.bodyOf.set(p, 'changer'); }
  }

  /** Puts all of it in the scene, standing where `root` is now. */
  enter(scene: THREE.Scene) {
    scene.add(this.root); if (!this.changer) return;
    this.root.updateMatrixWorld(true);
    const tube = this.rig.chains.find((c) => c.chain.id === 'filament_tube');
    this.changer.install(this.rig.axes.matrixWorld, tube); scene.add(this.changer.stand);
  }
  /** Everything that isn't the room. */
  get all(): THREE.Object3D[] { return this.changer ? [this.root, this.changer.stand] : [this.root]; }

  /** Gives its memory back. What it shares with other printers, such as materials, stays. */
  dispose() {
    // three.js ties what it knows of each drawn object to the object's material, and ours are shared:
    // without this event the whole printer would stay in memory.
    for (const all of [this.root, this.changer?.stand]) all?.traverse((o) => { if ((o as THREE.Mesh).isMesh || (o as THREE.Line).isLine) (o as THREE.Mesh).dispatchEvent({ type: 'dispose' } as never); });
    this.batches.dispose(); this.rig.dispose(); this.root.removeFromParent(); this.changer?.stand.removeFromParent();
  }

  private hidden: THREE.Object3D[] = [];
  /** Shows the separate parts and no blurs or batches, which the path tracer can't follow, or goes back. */
  photoMode(on: boolean) {
    this.batches.setPacked(!on);
    this.rig.showBelts(!on);
    if (!on) { for (const o of this.hidden) o.visible = true; this.hidden = []; return; }
    const hide = (o: THREE.Object3D) => { if (o.visible) { o.visible = false; this.hidden.push(o); } };
    for (const c of this.rig.chains) hide(c.object);
    for (const f of this.rig.fans) { f.disc.visible = false; f.rotor.visible = true; for (const c of f.rotor.children) c.visible = true; }
    this.rig.root.traverse((o) => { if ((o as any).isInstancedMesh) hide(o); });
  }

  /** What photo mode draws in place of belts, chains and rail balls: ordinary triangles. */
  forPhoto(): THREE.Object3D[] {
    const out: THREE.Object3D[] = [this.rig.bakeBelts()];
    for (const { object } of this.rig.chains) if ((object as THREE.Mesh).isMesh) {   // a cable or a tube
      const g = (object as THREE.Mesh).geometry, still = new THREE.BufferGeometry(); for (const k of ['position', 'normal', 'color']) if (g.attributes[k]) still.setAttribute(k, g.attributes[k]); still.setIndex(g.index);
      const from = (object as THREE.Mesh).material as THREE.MeshPhysicalNodeMaterial, plain = from.clone(); plain.positionNode = null;
      const copy = new THREE.Mesh(still, plain); copy.matrixAutoUpdate = false; copy.matrix.copy(object.matrixWorld); out.push(copy);
    }
    for (const c of this.rig.chains) c.object.traverse((o) => {
      const m = o as THREE.InstancedMesh; if (!m.isInstancedMesh || o.name !== `${c.object.name} link 0`) return;
      const at = new THREE.Matrix4();
      for (let i = 0; i < m.count; i++) {
        m.getMatrixAt(i, at);
        const copy = new THREE.Mesh(m.geometry, m.material); copy.matrixAutoUpdate = false; copy.matrix.multiplyMatrices(m.matrixWorld, at); out.push(copy);
      }
    });
    return out;
  }
}
