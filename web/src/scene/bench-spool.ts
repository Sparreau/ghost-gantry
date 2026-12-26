// The spool on the bench holds the filament that's in the printer. The room's model has it in red,
// in one mesh with a red spool on the shelf.
import * as THREE from 'three/webgpu';

/** The red the texture was painted with, linear, and its brightest winding (tools/room/build.py). */
const RED = 0.42, BRIGHTEST = 1.08;
/** Its color until a printer says what it holds. */
export const SPOOL_RED = '#a3100c';
/** The shelf is behind this, the bench in front, in meters. */
const SHELF_Z = -0.2;

export class BenchSpool {
  private material: THREE.MeshStandardNodeMaterial | null = null;
  private asked: string | null = null;

  /** Takes the bench's part out of the red filament's mesh, and makes its texture neutral. */
  split(mesh: THREE.Mesh) {
    const all = mesh.geometry, from = all.index!, at = all.attributes.position, v = new THREE.Vector3();
    mesh.updateWorldMatrix(true, false);
    const bench: number[] = [], shelf: number[] = [];
    for (let i = 0; i < from.count; i += 3) {
      const abc = [from.getX(i), from.getX(i + 1), from.getX(i + 2)];
      (v.fromBufferAttribute(at, abc[0]).applyMatrix4(mesh.matrixWorld).z > SHELF_Z ? bench : shelf).push(...abc);
    }
    const some = (index: number[]) => { const g = new THREE.BufferGeometry(); for (const [k, a] of Object.entries(all.attributes)) g.setAttribute(k, a); g.setIndex(index); return g; };
    const red = mesh.material as THREE.MeshStandardNodeMaterial, own = red.clone() as THREE.MeshStandardNodeMaterial;
    own.userData = red.userData;   // clone() turns the lamps' mask into text, and then no lamp shines on it
    (own as any).setupLightMap = (red as any).setupLightMap; (own as any).lightsNode = (red as any).lightsNode;
    own.name = 'filament on the bench'; own.map = neutral(red.map!);
    const spool = mesh.clone(); spool.name = 'bench filament'; spool.geometry = some(bench); spool.material = own;
    mesh.geometry = some(shelf); mesh.parent!.add(spool);
    this.material = own; own.color.set(SPOOL_RED).multiplyScalar(BRIGHTEST);
    if (this.asked) this.setColor(this.asked);
  }

  /** True if it changed. */
  setColor(color: string): boolean {
    if (this.asked === color && this.material) return false;
    this.asked = color; this.material?.color.set(color).multiplyScalar(BRIGHTEST);
    return !!this.material;
  }
}

/** The same windings, in white. */
function neutral(red: THREE.Texture) {
  const image = red.image as ImageBitmap, canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
  const g = canvas.getContext('2d')!; g.drawImage(image, 0, 0);
  const data = g.getImageData(0, 0, canvas.width, canvas.height), d = data.data;
  const table = Uint8Array.from({ length: 256 }, (_, i) => { const s = i / 255, l = (s < 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) / (RED * BRIGHTEST); return Math.round(255 * Math.min(1, l < 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)); });
  for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = table[d[i]];
  g.putImageData(data, 0, 0);
  const t = red.clone(); t.source = new THREE.Source(canvas); t.needsUpdate = true;
  return t;
}
