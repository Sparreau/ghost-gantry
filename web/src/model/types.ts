import type * as THREE from 'three/webgpu';

/** One line of the material table. The first rule whose pattern fits a part wins. */
export interface MaterialRule {
  /** Regular expression, not case sensitive, tested on "<cad path>/<name>". */
  match: string;
  /** `main` or `accent` for printed plastic in the printer's two colors, a library material, or `cad` for what the model file says. */
  material: string;
  /** For printed parts: which way was up on the print bed, in the model's own axes (Y up). */
  printUp?: [number, number, number];
  /** Shown on the part card, such as "ABS, printed". */
  label?: string;
}

export interface MaterialTable {
  /** How the model stands in the workshop, and where the camera starts. */
  rules: MaterialRule[];
  fallback: string;
}

export interface Part {
  id: string;
  name: string;
  /** What people read: the CAD name, tidied up. */
  title: string;
  source: string;
  license: string;
  cadPath: string;
  /** The converter's description of the finish, if it had one. */
  finish: string;
  /** Anything the converter noted, such as that the part is a stand-in. */
  note: string;
  materialLabel: string;
  materialKey: string;
  /** The model's groups it is in, such as "voron24-330/frame/panels". */
  group: string;
  /** From the converter: "always" can't be seen from outside; "closed" can't until panels or skirts come off. */
  hidden: '' | 'always' | 'closed';
  meshes: THREE.Mesh[];
  /** The same part with fewer triangles, by detail level (1, 2, 3). */
  lower: Map<number, THREE.Mesh[]>;
  /** Center and size in the model's own frame, in meters. */
  center: THREE.Vector3;
  size: THREE.Vector3;
  /** Where the part moves in the exploded view, in meters at full explosion. */
  explode: THREE.Vector3;
}

export interface Model {
  root: THREE.Group;
  parts: Part[];
  bounds: THREE.Box3;
}
