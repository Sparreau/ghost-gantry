// Reads any .glb in the format of docs/architecture.md and splits it into parts.
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { Model, Part } from './types';

MeshoptDecoder.useWorkers?.(4);

/** "m3x8_shcs__lod0" becomes "M3x8 SHCS". Known shorthand stays in capitals. */
export function tidyName(name: string) {
  const s = name.replace(/__lod\d+$/i, '').replace(/^\[[a-z]\]_?/i, '').replace(/\.\w{1,4}$/, '')
    .replace(/([_\s-]*(x\d+|v\d+|\(\d+\)|:\d+|\.\d{3}))+$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || name;
  return s.charAt(0).toUpperCase() + s.slice(1).replace(/\b(shcs|bhcs|fhcs|pcb|led|can|ebb|sb\d*|usb|ptfe|mgn\d*|m[2-8]x\d+)\b/gi, (w) => w.toUpperCase().replace(/X/, 'x'));
}

/** The printer's 3D models aren't on this PC. They're made from its makers' CAD: tools/get_models.py. */
export class NoModels extends Error {
  /** The simulated printer's name and its Mainsail, for the page's message. */
  printer = ''; mainsail = '';
  constructor(readonly files: string[]) { super(`these 3D models aren't here: ${files.join(', ')}`); }
}

/** Fails with `NoModels` if any of these isn't in local/models. Asks for no contents. */
export async function needModels(files: string[]) {
  const there = await Promise.all(files.map(async (f) => { const r = await fetch(`/local/models/${f}`, { method: 'HEAD' }); if (!r.ok && r.status !== 404) throw new Error(`Cannot check ${f} (HTTP ${r.status})`); return r.ok; }));
  const missing = files.filter((_, i) => !there[i]);
  if (missing.length) throw new NoModels(missing);
}

export async function loadGlb(url: string): Promise<THREE.Group> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder as any);
  const gltf = await loader.loadAsync(url);
  return gltf.scene as unknown as THREE.Group;
}

/** The names of the groups a part is in, such as "voron24-330/frame/panels". */
function groupOf(node: THREE.Object3D, root: THREE.Object3D) {
  const names: string[] = [];
  for (let at = node.parent; at && at !== root; at = at.parent) if (!/__lod\d+$/.test(at.userData.name ?? at.name)) names.unshift(at.userData.name ?? at.name);
  return names.join('/');
}

/** One part per node that holds meshes. Primitives of one node belong together. */
export function splitParts(root: THREE.Group): Model {
  root.updateMatrixWorld(true);
  // The model's own frame, but in meters whatever scale the root carries.
  const s = new THREE.Vector3().setFromMatrixScale(root.matrixWorld);
  const toModel = root.matrixWorld.clone().invert().premultiply(new THREE.Matrix4().makeScale(s.x, s.y, s.z));
  const parts: Part[] = [];
  const byNode = new Map<THREE.Object3D, Part>();
  const counts = new Map<string, number>();

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    // A part's CAD data sits on its node, whose levels of detail (and the faces of each) hang below it.
    let node: THREE.Object3D = mesh, lod = 0;
    for (let at: THREE.Object3D | null = mesh; at && at !== root; at = at.parent) {
      const level = /__lod(\d+)/i.exec(at.name);
      if (level) lod = Number(level[1]);
      if (at.userData.cad_path) { node = at; break; }
    }
    let part = byNode.get(node);
    if (!part) {
      const name = node.userData.name ?? node.name;
      const n = (counts.get(name) ?? 0) + 1; counts.set(name, n);
      part = {
        id: `${node.userData.cad_path ?? ''}|${name}|${n}`, name, title: tidyName(name),
        source: node.userData.source ?? 'unknown', license: node.userData.license ?? 'unknown',
        cadPath: String(node.userData.cad_path ?? ''),
        finish: (mesh.material as THREE.Material)?.userData?.finish ?? '',
        note: String(node.userData.note ?? ''), materialKey: '', materialLabel: '',
        group: groupOf(node, root), hidden: node.userData.hidden ?? '',
        meshes: [], lower: new Map(), center: new THREE.Vector3(), size: new THREE.Vector3(), explode: new THREE.Vector3(),
      };
      byNode.set(node, part); parts.push(part);
    }
    if (lod) {
      mesh.visible = false;
      const level = part.lower.get(lod); if (level) level.push(mesh); else part.lower.set(lod, [mesh]);
      return;
    }
    part.meshes.push(mesh);
  });

  const bounds = new THREE.Box3();
  for (const part of parts) {
    const b = new THREE.Box3();
    for (const m of part.meshes) {
      m.geometry.computeBoundingBox();
      b.union(m.geometry.boundingBox!.clone().applyMatrix4(toModel.clone().multiply(m.matrixWorld)));
    }
    b.getCenter(part.center); b.getSize(part.size);
    bounds.union(b);
  }
  return { root, parts, bounds };
}
