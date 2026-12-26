// What the mouse can do with parts: find them, choose them, fly to them, take the model apart and
// see through things.
import * as THREE from 'three/webgpu';
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { T } from '../tsl';
import type { Part } from '../model/types';
import type { Batches } from './batches';

/** Pixels per millimeter where the next simpler shape takes over. */
const STEPS = [11, 3.6, 1.15];

/** A pale shell that shows only where a surface turns away from you. */
function ghostMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial({ transparent: true, depthWrite: false, roughness: 0.35 });
  m.name = 'see-through';
  const rim = T.float(1).sub(T.normalView.dot(T.positionViewDirection).abs()).pow(2.2);
  m.colorNode = T.vec4(T.vec3(0.75, 0.78, 0.82), 1);
  m.opacityNode = rim.mul(0.30).add(0.035);
  return m;
}

export class PartTools {
  chosen: Part | null = null;
  hovered: Part | null = null;
  readonly ghosts = new Set<Part>();
  /** Parts nothing may show or point at, for whatever reason. */
  readonly hidden = new Set<Part>();
  onchange: () => void = () => {};
  /** Called when the picture itself changed and must be drawn again from scratch. */
  onscene: () => void = () => {};
  private ghost = ghostMaterial();
  private solid = new Map<THREE.Mesh, THREE.Material>();
  private ray = new THREE.Raycaster();
  private owner = new Map<THREE.Object3D, Part>();
  private flight: { t0: number; ms: number; from: THREE.Vector3; to: THREE.Vector3; a: THREE.Vector3; b: THREE.Vector3 } | null = null;

  constructor(private parts: Part[], private camera: THREE.PerspectiveCamera, private controls: OrbitControls, private batches: Batches) {
    (this.ray as any).firstHitOnly = true;
    for (const p of parts) for (const m of p.meshes) {
      this.owner.set(m, p);
      // Point at the same shape, whatever detail level is on screen.
      const full = shapeToPoint(m);
      (m as any).raycast = function (this: THREE.Mesh, ray: THREE.Raycaster, hits: THREE.Intersection[]) {
        const shown = this.geometry; this.geometry = full;
        acceleratedRaycast.call(this, ray as any, hits as any);
        this.geometry = shown;
      };
    }
  }

  /**
   * Picks each part's detail level. `density` is pixels per millimeter one meter away. A still
   * picture gets the next finer one. While things move, a quarter of the parts take their turn each time.
   */
  detail(density: number, still: boolean) {
    const eye = this.camera.position, turn = still ? null : (this.turn = (this.turn + 1) % 4); let changed = false, i = 0;
    for (const [o] of this.owner) {
      if (turn !== null && i++ % 4 !== turn) continue;
      const m = o as THREE.Mesh, levels = m.userData.levels as THREE.BufferGeometry[] | undefined; if (!levels) continue;
      const s = levels[0].boundingSphere ?? (levels[0].computeBoundingSphere(), levels[0].boundingSphere!);
      const d = Math.max(this.at.copy(s.center).applyMatrix4(m.matrixWorld).distanceTo(eye) - s.radius, 0.01);
      const px = density / d;                                  // pixels per mm
      const was = this.batches.has(m) ? this.batches.levelOf(m) : levels.indexOf(m.geometry);
      if (was < 0) continue;                                  // a wheel with a shape of its own for turning fast
      let level = 0; while (level < STEPS.length && px * (level === was - 1 ? 0.87 : 1) < STEPS[level]) level++;   // don't flicker between two
      if (still) level--;
      level = Math.min(Math.max(level, 0), levels.length - 1);
      if (this.batches.has(m)) changed = this.batches.setLevel(m, level) || changed;
      else if (m.geometry !== levels[level]) { m.geometry = levels[level]; changed = true; }
    }
    return changed;
  }
  private at = new THREE.Vector3();
  private turn = 0;

  /** Builds the search trees that make pointing at parts quick, a few at a time. */
  async index() {
    const todo = [...new Set(this.parts.flatMap((p) => p.meshes.map(shapeToPoint)))];
    let t = performance.now();
    for (const g of todo) {
      (g as any).boundsTree = new MeshBVH(g, { indirect: true } as any);
      if (performance.now() - t > 12) { await new Promise((r) => setTimeout(r)); t = performance.now(); }
    }
  }

  pick(x: number, y: number, ghosts = false): { part: Part; point: THREE.Vector3; distance: number } | null {
    this.ray.setFromCamera(new THREE.Vector2(x, y), this.camera);
    const meshes = [...this.owner.keys()].filter((m) => !this.hidden.has(this.owner.get(m)!) && (ghosts || !this.ghosts.has(this.owner.get(m)!)));
    const hit = this.ray.intersectObjects(meshes, false)[0];
    return hit ? { part: this.owner.get(hit.object)!, point: hit.point, distance: hit.distance } : null;
  }

  hover(part: Part | null) { if (part !== this.hovered) { this.hovered = part; this.onchange(); } }
  choose(part: Part | null) { if (part !== this.chosen) { this.chosen = part; this.onchange(); } }

  setGhost(part: Part, on: boolean) {
    if (on === this.ghosts.has(part)) return;
    for (const m of part.meshes) {
      if (on) { this.solid.set(m, m.material as THREE.Material); m.material = this.ghost; } else m.material = this.solid.get(m)!;
      this.batches.setAlone(m, on, on);
    }
    if (on) this.ghosts.add(part); else this.ghosts.delete(part);
    this.onchange(); this.onscene();
  }

  clearGhosts() { for (const p of [...this.ghosts]) this.setGhost(p, false); }

  /** The middle and size of a part as it stands now. */
  sphere(part: Part) {
    const box = new THREE.Box3();
    for (const m of part.meshes) { m.updateWorldMatrix(true, false); box.expandByObject(m); }
    return box.getBoundingSphere(new THREE.Sphere());
  }

  flyTo(target: THREE.Vector3, distance: number, ms = 750) {
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.fly(target.clone().addScaledVector(dir, distance), target, ms);
  }

  fly(position: THREE.Vector3, target: THREE.Vector3, ms = 750) {
    this.flight = { t0: performance.now(), ms, from: this.camera.position.clone(), to: position.clone(), a: this.controls.target.clone(), b: target.clone() };
  }

  zoomTo(part: Part) {
    const s = this.sphere(part);
    const fit = Math.max(s.radius, 0.0035) / Math.sin(THREE.MathUtils.degToRad(this.camera.fov) / 2) * 1.35;
    this.flyTo(s.center, Math.max(fit, 0.035));
  }

  stop() { this.flight = null; }
  get flying() { return this.flight !== null; }

  /** Moves the camera, what it looks at, and where it's flying by this much. */
  carry(by: THREE.Vector3) {
    const f = this.flight;
    for (const v of [this.camera.position, this.controls.target, ...(f ? [f.from, f.to, f.a, f.b] : [])]) v.add(by);
  }

  /** Moves the camera along its flight. Returns true while flying. */
  update() {
    const f = this.flight; if (!f) return false;
    const t = Math.min((performance.now() - f.t0) / f.ms, 1);
    const k = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    this.controls.target.lerpVectors(f.a, f.b, k);
    // Swing around rather than cutting through the model.
    const p = new THREE.Vector3().lerpVectors(f.from.clone().sub(f.a), f.to.clone().sub(f.b), k);
    const length = THREE.MathUtils.lerp(f.from.distanceTo(f.a), f.to.distanceTo(f.b), k);
    this.camera.position.copy(this.controls.target).add(p.setLength(length));
    if (t >= 1) this.flight = null;
    return true;
  }
}

/** The shape the mouse feels: one level down is plenty, and a quarter of the memory. */
function shapeToPoint(m: THREE.Mesh): THREE.BufferGeometry { return m.userData.levels?.[1] ?? m.geometry; }

/** Fills in where each part goes when the model comes apart: forward in the order it's stacked, and outward. */
export function planExplosion(parts: Part[], bounds: THREE.Box3) {
  const c = bounds.getCenter(new THREE.Vector3());
  for (const p of parts) {
    p.explode.set((p.center.x - c.x) * 1.1, (p.center.y - c.y) * 0.55, Math.max(p.center.z - bounds.min.z - 0.012, 0) * 1.5);
  }
}
