// The object being printed: the simulator's beads, drawn by the bead renderer inside the printer, and
// the bead the nozzle is laying down right now.
import * as THREE from 'three/webgpu';
import { createBeads, BEAD_BYTES, BEAD_KINDS, type Beads, type ColorMode } from '../beads/index.ts';
import type { LiveState } from '../live/index.ts';
import type { Moved } from '../live/protocol.ts';
import { T } from '../tsl';
import type { AreaLight } from './lights';
import { LayerCount } from './layers';
import { beadMeshes } from './print-mesh';

/** Cold to hot, linear: the same colors as `heat` in beads/wgsl.ts. */
const HEAT = [[0.024, 0.05, 0.342], [0.014, 0.328, 0.462], [0.078, 0.445, 0.069], [0.871, 0.352, 0.014], [0.658, 0.021, 0.012]];
const heat = (share: number) => { const x = Math.min(Math.max(share, 0), 1) * 4, i = Math.min(Math.floor(x), 3); return HEAT[i].map((v, k) => v + (HEAT[i + 1][k] - v) * (x - i)); };
const css = (c: number[]) => `#${new THREE.Color().setRGB(c[0], c[1], c[2]).getHexString()}`;

export type { ColorMode };
/** What the colors mean now. Line types: only those on the plate. */
export type Legend = { mode: 'kind'; kinds: { name: string; color: string }[] } | { mode: 'temperature'; range: [number, number]; colors: string[] } | { mode: 'tool' };

/** A pixel's normal while depth and normals are drawn, and its color in the lit pass. */
class NormalOrColor extends (THREE as any).Node {
  constructor() { super('vec4'); }
  setup(builder: any) { return builder.renderer.getMRT() ? T.vec4(T.packNormalToRGB(T.normalView), 1) : T.output; }
}

export class LivePrint {
  readonly beads: Beads;
  /** Shades the beads from the direction of the room's main light. Never lights anything itself. */
  private sun = new THREE.DirectionalLight('#ffffff', 1);
  /** Every record so far, kept for photo mode, which needs triangles. */
  private records = new Float32Array(1 << 16);
  private have = 0;
  private colors: string[] = ['#a4a5a2'];
  private laying: THREE.Mesh;
  private layingColor = T.uniform(new THREE.Color());
  /** Beads shown now. */
  shown = 0;
  mode: ColorMode = 'tool';
  /** Where the print is if it came off the bed. */
  private moved: Moved | null = null;
  /** One bit for each line type on the plate. */
  private kinds = 0;

  /** `axes` is the printer's own space: millimeters, Z up. */
  constructor(private renderer: THREE.WebGPURenderer, private axes: THREE.Object3D, private main: AreaLight, capacity = 1_600_000) {
    const beads = (this.beads = createBeads(renderer, { roughness: 0.40, capacity }));
    beads.core.look.unevenness = 0.012;   // more, and layers a few pixels tall blur into bands
    const o = beads.object as THREE.Mesh;
    o.userData.liveOnly = true;                   // photo mode gets a mesh instead
    axes.add(o);

    // The screen-space passes also need each pixel's normal and how its depth changed.
    const m = o.material as any;
    const before = (T.velocity as any).previousCameraViewMatrix.mul(T.cameraWorldMatrix).mul(T.vec4(T.positionView, 1)).z;
    // Spotlights look up a surface's place in the world, which for beads isn't the drawn triangle's.
    const setup = m.setup;
    m.setup = function (builder: any) { builder.context.positionWorld = this.receivedShadowPositionNode; return setup.call(this, builder); };
    m.mrtNode = T.mrt({ velocity: T.vec3(m.mrtNode.outputNodes.velocity, T.positionView.z.sub(before)), output: new NormalOrColor() });

    const plastic = new THREE.MeshPhysicalNodeMaterial({ roughness: 0.36 });
    plastic.name = 'plastic just laid'; plastic.colorNode = this.layingColor as any;
    this.laying = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 16, 1).rotateZ(Math.PI / 2).rotateX(Math.PI / 2), plastic);
    this.laying.name = 'bead being laid'; this.laying.matrixAutoUpdate = false; this.laying.frustumCulled = false; this.laying.visible = false;
    this.laying.userData.liveOnly = true;
    axes.add(this.laying);
    this.drawOnce();
  }

  private drawnFor: THREE.Matrix4 | null = null;
  /** Call before each frame. The live view draws the scene twice, depth first, and the beads must be the
   * same both times: worked out again for the second pass, a few could go missing and leave black holes. */
  newFrame() { this.drawnFor = null; }
  private drawOnce() {
    const beads = this.beads.object as THREE.Mesh, draw = beads.onBeforeRender;
    beads.onBeforeRender = (...all: Parameters<typeof draw>) => {
      const seenBy = all[2].projectionMatrix;
      if (this.drawnFor?.equals(seenBy)) return;
      draw.apply(beads, all); this.drawnFor = seenBy.clone();
    };
  }

  /** Moves the print to another printer's space. */
  moveTo(axes: THREE.Object3D) { this.axes = axes; axes.add(this.beads.object as THREE.Object3D, this.laying); }

  add(bytes: Uint8Array<ArrayBuffer>, first: number) {
    this.beads.append(bytes, first);
    const n = bytes.byteLength / BEAD_BYTES, need = (first + n) * 8;
    if (need > this.records.length) { const more = new Float32Array(Math.max(need, Math.ceil(this.records.length * 1.6))); more.set(this.records.subarray(0, this.have * 8)); this.records = more; }
    new Uint8Array(this.records.buffer).set(bytes, first * BEAD_BYTES);
    for (let i = BEAD_BYTES - 1; i < bytes.byteLength; i += BEAD_BYTES) this.kinds |= 1 << bytes[i];
    this.have = first + n;
  }

  clear() { this.beads.clear(); this.have = this.shown = this.kinds = 0; this.moved = null; this.laying.visible = false; }

  /** Colors the print by its plastic, by what each line is for, or by how hot it was laid. */
  colorBy(mode: ColorMode) { this.mode = mode; this.beads.colorBy(mode); }

  legend(): Legend {
    if (this.mode === 'temperature') return { mode: 'temperature', range: this.beads.temperatureRange, colors: HEAT.map(css) };
    if (this.mode === 'tool') return { mode: 'tool' };
    return { mode: 'kind', kinds: BEAD_KINDS.map((name, i) => ({ name, color: css(this.beads.core.look.kinds[i]), i })).filter((k) => this.kinds & (1 << k.i)) };
  }

  setColor(tool: number, color: string) { this.colors[tool] = color; this.beads.setToolColor(tool, color, 0.18); }

  /** Shows the first `count` beads and the one on its way to the nozzle. True if that changed the picture. */
  show(count: number, state: LiveState | null) {
    const M = state?.moved ?? null, was = this.moved, slid = M?.from !== was?.from || M?.x !== was?.x || M?.y !== was?.y || M?.turn !== was?.turn;
    if (slid) { this.moved = M && { ...M }; if (M) this.beads.move(M.from, M.x, M.y, M.turn); else this.beads.move(null); }
    const changed = slid || count !== this.shown; this.shown = count;
    this.beads.setVisibleCount(count);
    const L = state?.laying; this.laying.visible = !!L;
    if (L && state) {
      const top = L[2], [x0, y0] = this.placed(L[0], L[1], Infinity), w = L[3] / 1000, h = L[4] / 1000, x1 = state.xyz[0], y1 = state.xyz[1];
      const l = Math.hypot(x1 - x0, y1 - y0) || 1e-4, c = (x1 - x0) / l, d = (y1 - y0) / l, long = l + w * 0.5;
      this.laying.matrix.set(c * long, -d * w, 0, (x0 + x1) / 2, d * long, c * w, 0, (y0 + y1) / 2, 0, 0, h, top - h / 2, 0, 0, 0, 1);
      this.laying.matrixWorldNeedsUpdate = true;
      if (this.mode === 'tool') this.layingColor.value.set(this.colors[L[6]] ?? '#888888');
      else { const [low, high] = this.beads.temperatureRange, c = this.mode === 'kind' ? this.beads.core.look.kinds[L[7]] : heat((L[5] / 10 - low) / (high - low)); this.layingColor.value.setRGB(c[0], c[1], c[2]); }
    }
    return changed;
  }

  /** The layer being shown, from 1, and its height in mm. Null when there's no print. */
  layer(): { n: number; z: number } | null {
    return this.count.at(this.beads.layers, this.shown);
  }
  private count = new LayerCount();

  /** The place of the newest shown bead, in printer millimeters. */
  tip(out: THREE.Vector3) { const o = (this.shown - 1) * 8; return this.shown > 0 ? out.set(...this.placed(this.records[o + 3], this.records[o + 4], this.shown - 1), this.records[o + 5]) : null; }

  /** Where a point of bead `i` is now, from where it was laid. */
  private placed(x: number, y: number, i: number): [number, number] {
    const M = this.moved; if (!M || i < M.from) return [x, y];
    const c = Math.cos(M.turn), s = Math.sin(M.turn); return [c * x - s * y + M.x, s * x + c * y + M.y];
  }
  /** The records with a loose print where it is. */
  private placedRecords() {
    if (!this.moved) return this.records;
    const R = this.records.slice(0, this.shown * 8);
    for (let i = this.moved.from; i < this.shown; i++) for (const o of [i * 8, i * 8 + 3]) [R[o], R[o + 1]] = this.placed(R[o], R[o + 1], i);
    return R;
  }

  private solid: THREE.Group | null = null;
  /** What's shown now, as triangles in the scene for a photo `tall` pixels high, or null if there's nothing. */
  asMesh(material: THREE.Material, camera: THREE.PerspectiveCamera, tall: number): THREE.Group | null {
    if (!this.shown) return null;
    this.axes.updateMatrixWorld(true);
    const from = camera.getWorldPosition(new THREE.Vector3()).applyMatrix4(this.axes.matrixWorld.clone().invert()).round(), pixels = Math.round(tall / 2 / Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV() / 2)));
    const key = `${this.shown} ${this.mode} ${this.colors.join()} ${JSON.stringify(this.moved)} ${from.toArray()} ${pixels}`;
    if (this.solid?.name !== key) {
      this.solid?.children.forEach((m) => (m as THREE.Mesh).geometry.dispose());
      const [low, high] = this.beads.temperatureRange, STEPS = 32;
      const [colors, pick]: [number[][], (tool: number, kind: number, celsius: number) => number] =
        this.mode === 'tool' ? [this.colors.map((c) => new THREE.Color(c ?? '#888888').toArray()), (tool) => tool]
        : this.mode === 'kind' ? [this.beads.core.look.kinds, (_, kind) => kind]
        : [Array.from({ length: STEPS }, (_, i) => heat(i / (STEPS - 1))), (_, __, t) => Math.round(Math.min(Math.max((t - low) / (high - low), 0), 1) * (STEPS - 1))];
      this.solid = new THREE.Group().add(...beadMeshes(this.placedRecords(), this.shown, colors, pick, { from, pixels }).map((g) => new THREE.Mesh(g, material)));
      this.solid.name = key;
    }
    this.axes.matrixWorld.decompose(this.solid.position, this.solid.quaternion, this.solid.scale); this.solid.scale.setScalar(1);
    return this.solid;
  }

  /** Points the beads' own shadows at the main light, as seen from the bed. */
  relight() {
    const l = this.main, bed = new THREE.Vector3(165, 165, 30).applyMatrix4(this.axes.matrixWorld);
    this.sun.position.copy(l.position); this.sun.target.position.copy(bed);
    this.sun.updateMatrixWorld(); this.sun.target.updateMatrixWorld();
    this.sun.color.copy(l.color); this.sun.intensity = l.intensity * 0.2;
    this.beads.setLight(this.sun, (Math.max(l.width, l.height) / 2 / l.position.distanceTo(bed)) * 0.8);
  }
}
