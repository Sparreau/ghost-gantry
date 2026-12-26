// Draws the model as a see-through shell over the print. Where plastic sticks out through it by more
// than about a tenth of a millimeter, the plastic shows in front.
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import type { Pose } from './meter.ts';
import type { ShellShape } from './shell-shape.ts';

const T: any = TSL;                   // its types fight with ordinary shader math
/** How much nearer than it is the shell counts as, mm. */
const PULL = 0.12;

export class Shell {
  /** In printer millimeters: put it under whatever the beads are under, or under the beads. */
  readonly object = new THREE.Group();
  private readonly pull = T.uniform(PULL);
  private readonly skin = new THREE.MeshStandardNodeMaterial({ transparent: true, depthWrite: false, roughness: 1 });
  private readonly line = new THREE.LineBasicNodeMaterial({ transparent: true, depthWrite: false });
  private mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.skin);
  private lines = new THREE.LineSegments(new THREE.BufferGeometry(), this.line);

  constructor() {
    this.object.name = 'the model it should be';
    this.object.matrixAutoUpdate = false;
    this.object.visible = false;
    const away = (n: number) => {
      const p = T.positionView;
      return T.cameraProjectionMatrix.mul(T.vec4(p.mul(T.float(1).sub(this.pull.mul(n).div(p.length()))), 1));
    };
    const facing = T.normalView.dot(T.positionViewDirection).abs();
    this.skin.name = 'model shell';
    this.skin.vertexNode = away(1);
    // Lit by the room like everything else, so it tints the plastic whatever its color, and hides none.
    this.skin.colorNode = T.vec3(0.09, 0.36, 0.66);
    this.skin.emissiveNode = T.vec3(0.004, 0.016, 0.03);
    this.skin.opacityNode = facing.oneMinus().pow(3).mul(0.35).add(0.24);
    this.line.name = 'model edges';
    this.line.vertexNode = away(1.6);
    this.line.colorNode = T.vec3(0.36, 0.62, 0.8);
    this.line.opacityNode = T.float(0.8);
    this.mesh.renderOrder = 5;
    this.lines.renderOrder = 6;
    this.mesh.castShadow = this.mesh.receiveShadow = false;
    this.object.add(this.mesh, this.lines);
    // Photo mode builds its own triangles from what's in the scene; this isn't a real thing.
    this.object.userData.liveOnly = this.mesh.userData.liveOnly = this.lines.userData.liveOnly = true;
    this.mesh.onBeforeRender = () => { this.pull.value = PULL * Math.hypot(...this.scaleOf()); };
  }

  /** Size of a printer millimeter in the scene. */
  private scaleOf(): [number, number, number] {
    const e = (this.object.parent ?? this.object).matrixWorld.elements;
    return [e[0], e[1], e[2]];
  }

  set shape(s: ShellShape | null) {
    this.mesh.geometry.dispose();
    this.lines.geometry.dispose();
    const g = new THREE.BufferGeometry(), l = new THREE.BufferGeometry();
    if (s) {
      g.setAttribute('position', new THREE.BufferAttribute(s.position, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(s.normal, 3));
      if (s.edges.length) l.setAttribute('position', new THREE.BufferAttribute(s.edges, 3));
    }
    this.mesh.geometry = g;
    this.lines.geometry = l;
    this.mesh.visible = !!s;
    this.lines.visible = !!s?.edges.length;
  }

  set pose({ turn: r, move: m, scale: k }: Pose) {
    this.object.matrix.set(
      r[0] * k, r[1] * k, r[2] * k, m[0], r[3] * k, r[4] * k, r[5] * k, m[1], r[6] * k, r[7] * k, r[8] * k, m[2], 0, 0, 0, 1);
    this.object.matrixWorldNeedsUpdate = true;
  }

  dispose(): void {
    this.shape = null;
    this.object.removeFromParent();
    this.skin.dispose();
    this.line.dispose();
  }
}
