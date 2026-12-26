// Draws parts that share a material in one go. Every part stays an ordinary mesh, which keeps
// pointing, taking apart and photo mode simple, but the live view hides those and draws these
// batches instead: hundreds of separate draws cost the processor more than the picture costs the
// graphics card.
//
// Each moving body of the printer has batches of its own that ride along with it, so moving the
// toolhead moves a few objects, not its two hundred parts, and temporal anti-aliasing knows how each
// pixel moved. Shadows are drawn from separate batches with the simplest shapes, on layer 1.
import * as THREE from 'three/webgpu';

/** What shadow cameras see. */
export const CASTERS = 1;

interface Slot { batch: THREE.BatchedMesh; id: number }
interface Seat { slot: Slot; caster: Slot | null; body: Body; levels: number[]; level: number; rest: THREE.Matrix4; alone: boolean; hidden: boolean; ghost: boolean }
interface Body { seat: THREE.Group; tree: Hidden; loose: THREE.Group; packs: THREE.Group }

/** The separate parts, hidden or not. three.js would work out where each of them is on every frame; this
 * does it only when their body has moved, or one of them has. */
class Hidden extends THREE.Group {
  stale = true;
  private was = new THREE.Matrix4();
  override updateMatrixWorld(force?: boolean) {
    const seat = this.parent; if (!this.stale && seat && this.was.equals(seat.matrixWorld)) return;
    this.stale = false; if (seat) this.was.copy(seat.matrixWorld); super.updateMatrixWorld(force);
  }
}

const KEYS = ['position', 'normal', 'uv', 'uv1', 'color'];
/** The one material shadow maps need: they only look at depth. */
const dark = new THREE.MeshBasicMaterial(); dark.name = 'casts shadows';

export class Batches {
  private seats = new Map<THREE.Mesh, Seat>();
  private bodies: Body[] = [];
  /** False while photo mode needs the separate parts. */
  private packed = true;
  /** Draws and triangles added up over all batches, for the record. */
  readonly size = { batches: 0, parts: 0, bytes: 0 };

  /** `frame` is the space parts are placed in: the printer's root, in its CAD pose. */
  constructor(private frame: THREE.Object3D) { frame.updateWorldMatrix(true, true); }

  /** Takes over `meshes`, which move with `holder`. `shadow` is the detail level their shadows use. */
  add(holder: THREE.Object3D, meshes: THREE.Mesh[], shadow: number, frame = this.frame) {
    if (!meshes.length) return;
    const body: Body = { seat: new THREE.Group(), tree: new Hidden(), loose: new THREE.Group(), packs: new THREE.Group() };
    this.bodies.push(body);
    body.seat.name = `parts:${holder.name}`; body.seat.matrixAutoUpdate = false;
    body.seat.matrix.copy(holder.matrixWorld).invert().multiply(frame.matrixWorld);
    body.packs.userData.liveOnly = true;
    body.tree.visible = false;
    body.seat.add(body.tree, body.loose, body.packs);
    const toFrame = frame.matrixWorld.clone().invert();
    const byMaterial = new Map<THREE.Material, THREE.Mesh[]>(), rest = new Map<THREE.Mesh, THREE.Matrix4>();
    for (const m of meshes) {
      rest.set(m, toFrame.clone().multiply(m.matrixWorld));
      const k = m.material as THREE.Material, l = byMaterial.get(k); if (l) l.push(m); else byMaterial.set(k, [m]);
    }
    holder.add(body.seat);
    for (const m of meshes) { body.tree.add(m); m.matrixAutoUpdate = false; m.matrix.copy(rest.get(m)!); }
    for (const [material, list] of byMaterial) {
      // Copies of one shape next to each other become one draw.
      list.sort((a, b) => a.geometry.id - b.geometry.id);
      const { batch, ids } = this.pack(list, material, (m) => levelsOf(m), KEYS);
      for (const m of list) {
        const levels = levelsOf(m).map((g) => ids.get(g)!), id = batch.addInstance(levels[0]);
        batch.setMatrixAt(id, rest.get(m)!);
        this.seats.set(m, { slot: { batch, id }, caster: null, body, levels, level: 0, rest: rest.get(m)!, alone: false, hidden: false, ghost: false });
      }
      body.packs.add(batch);
    }
    const casting = meshes.filter((m) => m.castShadow);
    if (casting.length) {
      const pick = (m: THREE.Mesh) => { const l = levelsOf(m); return [l[Math.min(shadow, l.length - 1)]]; };
      casting.sort((a, b) => pick(a)[0].id - pick(b)[0].id);
      const { batch, ids } = this.pack(casting, dark, pick, ['position']);
      for (const m of casting) {
        const id = batch.addInstance(ids.get(pick(m)[0])!);
        batch.setMatrixAt(id, rest.get(m)!);
        this.seats.get(m)!.caster = { batch, id };
      }
      batch.name = 'shadows'; batch.receiveShadow = false; batch.layers.set(CASTERS);
      body.packs.add(batch);
    }
  }

  private pack(list: THREE.Mesh[], material: THREE.Material, shapes: (m: THREE.Mesh) => THREE.BufferGeometry[], keys: string[]) {
    const all = [...new Set(list.flatMap(shapes))];
    const vertices = all.reduce((n, g) => n + g.attributes.position.count, 0), indices = all.reduce((n, g) => n + g.index!.count, 0);
    const batch = new THREE.BatchedMesh(list.length, vertices, indices, material);
    batch.name = `batch: ${material.name}`;
    batch.castShadow = batch.receiveShadow = true;
    batch.frustumCulled = false; batch.sortObjects = false; batch.perObjectFrustumCulled = true;
    batch.matrixAutoUpdate = false;
    const ids = new Map<THREE.BufferGeometry, number>(), own = keys.length === KEYS.length;
    for (const g of all) {
      const slim = own ? g : new THREE.BufferGeometry().setIndex(g.index).setAttribute('position', g.attributes.position);
      const id = batch.addGeometry(slim); ids.set(g, id);
      if (!own || g.userData.shared) continue;
      // Keep one copy of the numbers: the part's own geometry becomes a window into the batch's.
      g.userData.shared = true;
      const { vertexStart, vertexCount } = batch.getGeometryRangeAt(id)! as any;
      for (const k of KEYS) {
        const from = batch.geometry.attributes[k] as THREE.BufferAttribute, n = from.itemSize;
        g.setAttribute(k, new THREE.BufferAttribute((from.array as Float32Array).subarray(vertexStart * n, (vertexStart + vertexCount) * n), n));
      }
    }
    this.size.batches++; this.size.parts += list.length;
    this.size.bytes += Object.values(batch.geometry.attributes).reduce((n, a) => n + (a as THREE.BufferAttribute).array.byteLength, 0) + batch.geometry.index!.array.byteLength;
    return { batch, ids };
  }

  has(mesh: THREE.Mesh) { return this.seats.has(mesh); }
  dispose() { for (const b of this.bodies) for (const o of b.packs.children) (o as THREE.BatchedMesh).dispose(); }
  get meshes() { return this.seats.keys(); }

  /** Moves a part away from its place: `by` is in the frame's space. Null puts it back. */
  move(mesh: THREE.Mesh, by: THREE.Matrix4 | null) {
    const s = this.seats.get(mesh); if (!s) return;
    if (by) mesh.matrix.multiplyMatrices(by, s.rest); else mesh.matrix.copy(s.rest);
    mesh.matrixWorldNeedsUpdate = true; s.body.tree.stale = true;
    s.slot.batch.setMatrixAt(s.slot.id, mesh.matrix);
    s.caster?.batch.setMatrixAt(s.caster.id, mesh.matrix);
  }

  /** A part's colors were changed in its own geometry, which is a window into the batch's. */
  repaint(mesh: THREE.Mesh) {
    const s = this.seats.get(mesh); if (s) (s.slot.batch.geometry.attributes.color as THREE.BufferAttribute).needsUpdate = true;
  }

  setLevel(mesh: THREE.Mesh, level: number) {
    const s = this.seats.get(mesh); if (!s) return false;
    const to = Math.min(level, s.levels.length - 1);
    if (s.level === to) return false;
    s.level = to;
    s.slot.batch.setGeometryIdAt(s.slot.id, s.levels[to]);
    return true;
  }
  levelOf(mesh: THREE.Mesh) { return this.seats.get(mesh)?.level ?? 0; }

  private show(mesh: THREE.Mesh, s: Seat) {
    s.slot.batch.setVisibleAt(s.slot.id, !s.alone && !s.hidden);
    s.caster?.batch.setVisibleAt(s.caster.id, !s.ghost && !s.hidden);
    const home = s.alone ? s.body.loose : s.body.tree;
    if (mesh.parent !== home) { home.add(mesh); mesh.matrixWorldNeedsUpdate = true; s.body.tree.stale = true; }
    mesh.visible = !s.hidden;
  }

  /** Takes a part out of its batch and shows its own mesh, or puts it back. A ghost has no shadow. */
  setAlone(mesh: THREE.Mesh, alone: boolean, ghost = false) {
    const s = this.seats.get(mesh); if (!s) return;
    s.alone = alone; s.ghost = ghost; this.show(mesh, s);
  }

  /** Leaves a part out of the picture altogether. */
  setHidden(mesh: THREE.Mesh, hidden: boolean) {
    const s = this.seats.get(mesh); if (!s || s.hidden === hidden) return;
    s.hidden = hidden; this.show(mesh, s);
  }

  /** Shows every part as its own mesh (false) or the batches (true). */
  setPacked(on: boolean) {
    this.packed = on;
    for (const b of this.bodies) { b.tree.visible = !on; b.packs.visible = on; b.seat.updateWorldMatrix(true, true); }
  }
  get isPacked() { return this.packed; }
}

const levelsOf = (m: THREE.Mesh): THREE.BufferGeometry[] => m.userData.levels ?? [m.geometry];
