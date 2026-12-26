// Gives every part its material from a table, and puts printed parts into their print frame.
import * as THREE from 'three/webgpu';
import { BOARDS, boardMaterial, clearMaterial, diffuserMaterial, solidData, solidFor, solidMaterial } from './library';
import { describeEdges, type PartData } from './edges';
import { printedData, printedMaterial } from './printed';
import type { MaterialRule, MaterialTable, Part } from '../model/types';

/** The printer's two plastic colors, as CSS colors. */
export interface Palette { main: string; accent: string }

const SLOTS: Record<string, number> = { main: 0, accent: 1 };
/** The converter's names for printed plastic. */
const PRINTED: Record<string, string> = { printed_main: 'main', printed_accent: 'accent', printed_clear: 'led-diffuser' };

/** A shader and what its vertices carry: a printed color, packed numbers, or just a vertex color. */
interface Look { material: THREE.MeshPhysicalNodeMaterial; slot?: number; data?: PartData; flat?: number[] }

export class MaterialSet {
  private colors: THREE.Color[];
  readonly printed: THREE.MeshPhysicalNodeMaterial;
  readonly solid = solidMaterial();
  /** The print plate's own copy, because the printed object's beads shade it. */
  readonly plate = solidMaterial();
  readonly board = boardMaterial();
  readonly diffuser = diffuserMaterial();
  readonly clear = clearMaterial();

  palette: Palette;

  constructor(palette: Palette) {
    this.palette = palette;
    this.colors = [new THREE.Color(palette.main), new THREE.Color(palette.accent)];
    this.printed = printedMaterial(this.colors);
  }

  /** The shader for a material name, and the numbers its vertices carry. */
  get(key: string): Look {
    if (key in SLOTS) return { material: this.printed, slot: SLOTS[key] };
    if (key in BOARDS) return { material: this.board, flat: [...BOARDS[key], 1] };
    if (key === 'led-diffuser') return { material: this.diffuser, flat: [1, 1, 1, 1] };
    if (key === 'plastic_clear') return { material: this.clear, flat: [1, 1, 1, 1] };
    return { material: key === 'pei' ? this.plate : this.solid, data: solidData(solidFor(key)) };
  }

  setPalette(p: Palette) {
    this.palette = p;
    this.colors[0].set(p.main); this.colors[1].set(p.accent);
  }
}

const compiled = new Map<MaterialRule, RegExp>();

export function ruleFor(table: MaterialTable, part: { name: string; cadPath: string }): MaterialRule {
  const text = `${part.cadPath}/${part.name}`;
  for (const r of table.rules) {
    let re = compiled.get(r);
    if (!re) compiled.set(r, (re = new RegExp(r.match, 'i')));
    if (re.test(text)) return r;
  }
  return { match: '', material: table.fallback };
}

const isPrinted = (key: string) => key in SLOTS;

/** A repeatable number from 0 to 1 for a name, so a part's unevenness never changes. */
export function seedOf(text: string) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0) % 9973) / 9973;
}

const _p = new THREE.Vector3();

interface Prepared {
  geometry: THREE.BufferGeometry; undo: THREE.Matrix4;
  /** How the CAD's axes became the material's, for the other detail levels. */
  spin: THREE.Matrix4; shift: THREE.Matrix4; seam: THREE.Vector2;
  lower: Map<number, THREE.BufferGeometry>;
}

/** The axis a part was turned around: the one whose two other sizes match. */
function turnedAxis(geo: THREE.BufferGeometry): THREE.Vector3 {
  geo.computeBoundingBox();
  const s = geo.boundingBox!.getSize(new THREE.Vector3());
  const d = [Math.abs(s.y - s.z), Math.abs(s.x - s.z), Math.abs(s.x - s.y)].map((v, i) => v / Math.max(s.x, s.y, s.z, 1e-9) + (i === 2 ? -1e-6 : 0));
  const k = d.indexOf(Math.min(...d));
  return new THREE.Vector3(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0);
}

/**
 * Copies a geometry into the frame its material works in: meters, with Z along `up`.
 * Printed parts: Z is up from the print bed and the lowest point is on the bed.
 * Others: Z is the part's own axis, through its center.
 */
function prepareGeometry(source: THREE.BufferGeometry, scale: THREE.Vector3, up: THREE.Vector3 | null, seed: number, look: Look, like?: Prepared, far = false): Prepared {
  const printed = up !== null;
  const geo = source.clone();
  for (const name of Object.keys(geo.attributes)) if (!['position', 'normal', 'uv'].includes(name)) geo.deleteAttribute(name);
  geo.applyMatrix4(new THREE.Matrix4().makeScale(scale.x, scale.y, scale.z));
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const spin = like?.spin ?? new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(up ?? turnedAxis(geo), new THREE.Vector3(0, 0, 1)));
  geo.applyMatrix4(spin);
  geo.computeBoundingBox();
  const b = geo.boundingBox!;
  const shift = like?.shift ?? new THREE.Matrix4().makeTranslation(-(b.min.x + b.max.x) / 2, -(b.min.y + b.max.y) / 2, printed ? -b.min.z : -(b.min.z + b.max.z) / 2);
  geo.applyMatrix4(shift);
  const undo = shift.clone().multiply(spin).invert();

  // Slicers hide the seam in the farthest corner one way, usually toward the back.
  const pos = geo.attributes.position;
  const seam = like?.seam ?? new THREE.Vector2();
  if (printed && !like) {
    let best = -Infinity;
    const a = seed * 1.2 + 0.4;
    for (let i = 0; i < pos.count; i++) {
      const s = pos.getX(i) * Math.cos(a) + pos.getY(i) * Math.sin(a);
      if (s > best) { best = s; seam.set(pos.getX(i) * 1000, pos.getY(i) * 1000); }
    }
  }
  if (look.flat) {
    const color = new Float32Array(pos.count * 4);
    for (let i = 0; i < pos.count; i++) color.set(look.flat, i * 4);
    geo.setAttribute('color', new THREE.BufferAttribute(color, 4));
    // Where on the panel's face a point is, and half the face's size, both in mm: clear panels show their rims.
    geo.computeBoundingBox();
    const half = geo.boundingBox!.max.toArray().map((v) => v * 1000), [a, b] = [0, 1, 2].sort((i, j) => half[j] - half[i]);
    const at = new Float32Array(pos.count * 2), size = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) { at.set([pos.getComponent(i, a) * 1000, pos.getComponent(i, b) * 1000], i * 2); size.set([half[a], half[b]], i * 2); }
    geo.setAttribute('uv', new THREE.BufferAttribute(at, 2));
    geo.setAttribute('uv1', new THREE.BufferAttribute(size, 2));
    return { geometry: geo, undo, spin, shift, seam, lower: new Map() };
  }
  const done = describeEdges(geo, look.data ?? printedData(seed, 1, look.slot!, seam.x, seam.y), !far);
  geo.dispose();
  return { geometry: done, undo, spin, shift, seam, lower: new Map() };
}

/**
 * Gives every part its material, with each mesh's geometry in the frame its material needs. The
 * model's tree of groups stays as it is, and identical parts keep sharing one geometry. Printed parts
 * are uneven each in its own way, unless `alike`: then those with one name share a shape too, which a row
 * of ten lanes needs to fit in memory.
 */
export function assignMaterials(parts: Part[], root: THREE.Object3D, table: MaterialTable, set: MaterialSet, alike = false) {
  root.updateMatrixWorld(true);
  const toModel = root.matrixWorld.clone().invert();
  const cache = new Map<string, Prepared>();

  for (const part of parts) {
    const rule = ruleFor(table, part);
    part.materialKey = rule.material;
    part.materialLabel = rule.label ?? part.finish;
    for (const mesh of part.meshes) {
      // `cad` keeps the finish the CAD file gives each face.
      const own = (mesh.material as THREE.Material).name;
      const material = rule.material === 'cad' ? (PRINTED[own] ?? own) : rule.material;
      const printed = isPrinted(material);
      const look = set.get(material);
      const m = toModel.clone().multiply(mesh.matrixWorld);
      const scale = new THREE.Vector3().setFromMatrixScale(m);
      if (m.determinant() < 0) scale.x *= -1;
      const rigid = m.clone().scale(_p.set(1 / scale.x, 1 / scale.y, 1 / scale.z));
      const up = printed ? new THREE.Vector3(...(rule.printUp ?? [0, 1, 0])).normalize().transformDirection(rigid.clone().invert()) : null;
      const seed = printed ? seedOf(alike ? part.name : part.id) : 0;
      const inParent = (q: THREE.Mesh) => q.matrixWorld.clone().multiply(q.matrix.clone().invert()).invert().multiply(root.matrixWorld).multiply(rigid).multiply(ready!.undo);
      const key = [mesh.geometry.uuid, scale.toArray().map((v) => v.toPrecision(5)), up?.toArray().map((v) => v.toFixed(4)) ?? 'axis', seed, look.slot, look.data?.a, look.data?.b, look.flat].join('|');
      const lower: [THREE.Mesh, THREE.BufferGeometry][] = [];
      let ready = cache.get(key);
      if (!ready) cache.set(key, (ready = prepareGeometry(mesh.geometry, scale, up, seed, look)));
      const index = part.meshes.indexOf(mesh);
      for (const [level, meshes] of part.lower) {
        // Several pieces of one part are told apart by their finish.
        const same = meshes.filter((q) => (q.material as THREE.Material).name === own);
        const nth = part.meshes.slice(0, index).filter((q) => (q.material as THREE.Material).name === own || q.userData.finish === own).length;
        const other = same[nth];
        if (!other) continue;
        if (!ready.lower.has(level)) ready.lower.set(level, prepareGeometry(other.geometry, scale, up, seed, look, ready, level > 1).geometry);
        lower.push([other, ready.lower.get(level)!]);
      }
      const levels = [ready.geometry];
      for (let l = 1; l <= Math.max(0, ...ready.lower.keys()); l++) levels.push(ready.lower.get(l) ?? levels[l - 1]);
      // Not enumerable, because three.js copies userData as text and photo mode copies every mesh.
      Object.defineProperty(mesh.userData, 'levels', { value: levels, writable: true, configurable: true, enumerable: false });
      mesh.userData.finish = own;
      for (const [q, geometry] of [[mesh, ready.geometry] as const, ...lower]) {
        inParent(q).decompose(q.position, q.quaternion, q.scale); q.scale.set(1, 1, 1); q.updateMatrix();
        q.userData.finish = own;
        q.geometry = geometry; q.material = look.material;
        q.receiveShadow = true; q.castShadow = !look.material.transparent;
      }
      mesh.visible = true;
    }
  }
  root.updateMatrixWorld(true);
}
