// The inside of the printer, for the light its own body keeps out. The room's soft light was captured
// without the printer, and the lamps' shadows don't know that a clear panel takes a little of their light.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';

/** Turns the world into the inside's box, -1 to 1 each way. */
const toBox = T.uniform(new THREE.Matrix4());
/** The shares its frame, back and gantry keep of the room's soft light, and its clear panels of a lamp's. */
const soft = T.uniform(0), panels = T.uniform(0);
const undo = new THREE.Matrix4();

/** Tuned against photo mode, whose panels take 5% at each of their two faces. */
const SOFT = 0.4, PANEL = 0.1;

export const inside = {
  soft, panels,
  /** `axes` is the printer's, in mm; `box` its inside in them. `there`: 0 to 1, how much of its frame is in place, and of its panels. */
  set(axes: THREE.Matrix4, box: THREE.Box3, there: { frame: number; panels: number }) {
    const c = box.getCenter(center), h = box.getSize(half).multiplyScalar(0.5);
    toBox.value.makeScale(1 / h.x, 1 / h.y, 1 / h.z).multiply(shift.makeTranslation(-c.x, -c.y, -c.z)).multiply(undo.copy(axes).invert());
    soft.value = SOFT * there.frame; panels.value = PANEL * there.panels * there.frame;
  },
  /** What's left of light where a material is drawn, if the inside keeps this share of it. */
  left(share: any, builder: any) {
    if (builder.material?.name === 'beads') return share.oneMinus();   // always inside, and drawn without a position of their own
    const p = T.abs(toBox.mul(T.vec4(T.positionWorld, 1)).xyz).toVar();
    return share.mul(T.smoothstep(0.93, 1, p.x.max(p.y).max(p.z)).oneMinus()).oneMinus();
  },
};
const center = new THREE.Vector3(), half = new THREE.Vector3(), shift = new THREE.Matrix4();
