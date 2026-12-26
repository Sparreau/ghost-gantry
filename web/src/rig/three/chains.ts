// Cable chains, cables and tubes between moving ends. They follow the curves in chain-path.ts, so nothing
// stretches when the printer moves.
import * as THREE from 'three/webgpu';
import { Fn, attribute, positionGeometry, positionPrevious } from 'three/tsl';
import { Curve, SpringyCable, chainPivots, slidingTube } from '../chain-path.ts';
import type { Kinematics } from '../kinematics.ts';
import { apply, rotate, unit } from '../math.ts';
import type { Chain, V3 } from '../structure.ts';
import { chamferBox, join } from './mesh-builder.ts';

/** An open link: two side plates and two bridges, with room for wires. Along X, `w` across Y. */
function linkGeometry(w: number, h: number, pitch: number): THREE.BufferGeometry {
  const t = Math.max(1.2, w * 0.09), plate = (y: number, inset: number, x: number) => chamferBox(pitch * 0.82, t, h, 0.5).translate(x, y - Math.sign(y) * inset, 0);
  const parts: THREE.BufferGeometry[] = [];
  for (const s of [1, -1]) {
    parts.push(plate((s * (w - t)) / 2, 0, -pitch * 0.14), plate((s * (w - t)) / 2, t, pitch * 0.16));
    parts.push(new THREE.CylinderGeometry(h * 0.2, h * 0.2, t * 0.7, 20).translate(-pitch * 0.42, s * (w / 2 + t * 0.1), 0));
    parts.push(chamferBox(pitch * 0.42, w - t, t, 0.35).translate(-pitch * 0.14, 0, (s * (h - t)) / 2));
  }
  return join(parts);
}

/** One link as the CAD has it: its meshes at each level of detail, finest first, with where each is in
 * the link's own frame: the middle between its pivots, X to the next pivot, Y along the fold's axis. */
export type LinkLevels = { geometry: THREE.BufferGeometry; material: THREE.Material | THREE.Material[]; at: THREE.Matrix4 }[][];

/** A copy moved by `at`. Packed numbers become plain ones first, or they'd run out of range. */
function placed(from: THREE.BufferGeometry, at: THREE.Matrix4): THREE.BufferGeometry {
  const g = from.clone(), v = new THREE.Vector3();
  for (const name of ['position', 'normal']) {
    const a = g.getAttribute(name);
    if (!a) continue;
    const f = new Float32Array(a.count * 3);
    for (let i = 0; i < a.count; i++) v.fromBufferAttribute(a as THREE.BufferAttribute, i).toArray(f, i * 3);
    g.setAttribute(name, new THREE.BufferAttribute(f, 3));
  }
  return g.applyMatrix4(at);
}

export class ChainMesh {
  readonly chain: Chain;
  readonly object: THREE.Mesh | THREE.Group;
  /** Length as drawn, for tests. */
  length = 0;
  readonly curve: Curve;
  private readonly cable: SpringyCable | null = null;
  /** Links at each level of detail, finest first. All share one list of places. */
  private levels: THREE.InstancedMesh[][] = [];
  private readonly places: THREE.InstancedBufferAttribute | null = null;
  private readonly sides = 12;
  private side: V3 = [1, 0, 0];
  private first = true;

  /** `points`: how many a cable or tube is drawn with. */
  constructor(chain: Chain, material: THREE.Material, points = chain.bend_radius ? 128 : 56) {
    this.chain = chain;
    if (chain.kind === 'chain') {
      const n = Math.max(2, Math.round(chain.length / (chain.pitch ?? 15)));
      this.pitch = chain.length / n;
      this.curve = new Curve(n + 1);
      this.places = new THREE.InstancedBufferAttribute(new Float32Array(n * 16), 16);   // not DynamicDrawUsage: three.js would send that again for every draw
      this.object = new THREE.Group();
      this.use([[{ geometry: linkGeometry(chain.width ?? 15, chain.height ?? 12, this.pitch), material, at: new THREE.Matrix4() }]]);
    } else {
      this.curve = new Curve(points);
      this.cable = new SpringyCable(chain.length);
      const count = this.curve.count * (this.sides + 1), g = new THREE.BufferGeometry(), idx: number[] = [];
      for (const name of ['position', 'normal', 'before']) g.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * 3), 3));
      for (let i = 0; i + 1 < this.curve.count; i++) for (let j = 0; j < this.sides; j++) {
        const o = i * (this.sides + 1) + j, q = o + this.sides + 1;
        idx.push(o, o + 1, q, q, o + 1, q + 1);
      }
      g.setIndex(idx);
      const m = (material as THREE.MeshStandardNodeMaterial).clone();
      m.positionNode = Fn((_: unknown, builder: any) => {
        if (builder.needsPreviousData()) (positionPrevious as any).assign(attribute('before', 'vec3'));
        return positionGeometry;
      })() as any;
      this.object = new THREE.Mesh(g, m);
    }
    this.object.name = `chain:${chain.id}`; this.object.frustumCulled = false;
    this.object.castShadow = this.object.receiveShadow = true;
  }
  private readonly pitch: number = 0;

  /** Draws these links from now on. */
  use(link: LinkLevels): void {
    this.object.clear();
    this.levels = link.map((parts, level) => parts.map((p) => {
      const m = new THREE.InstancedMesh(placed(p.geometry, p.at), p.material, this.curve.count - 1);
      m.instanceMatrix = this.places!; m.name = `${this.object.name} link ${level}`;
      m.frustumCulled = false; m.castShadow = m.receiveShadow = true; m.visible = level === 0;
      this.object.add(m); return m;
    }));
  }

  /** The frame of link `i` now, in printer axes: where a CAD link must be to be its likeness. */
  frame(i: number): THREE.Matrix4 { return new THREE.Matrix4().fromArray(this.places!.array, i * 16); }

  /** The link whose middle is nearest a point in printer axes. */
  nearest(p: V3): number {
    const A = this.places!.array; let best = 0, least = Infinity;
    for (let i = 0; i + 1 < this.curve.count; i++) { const d = Math.hypot(A[i * 16 + 12] - p[0], A[i * 16 + 13] - p[1], A[i * 16 + 14] - p[2]); if (d < least) { least = d; best = i; } }
    return best;
  }

  /** Full links within `near` mm of the camera, simpler ones further off. */
  detail(eye: THREE.Vector3 | null, near: number): void {
    if (this.levels.length < 2) return;
    const A = this.curve.points; let least = Infinity;
    if (eye) for (let i = 0; i < A.length; i += 6) least = Math.min(least, (A[i] - eye.x) ** 2 + (A[i + 1] - eye.y) ** 2 + (A[i + 2] - eye.z) ** 2);
    const show = !eye || least < near * near ? 0 : least < 9 * near * near ? 1 : this.levels.length - 1;
    this.levels.forEach((l, i) => l.forEach((m) => { m.visible = i === show; }));
  }

  update(k: Kinematics): void {
    const c = this.chain, A = k.body(c.from.body), B = k.body(c.to.body);
    const a = apply(A, c.from.at), b = apply(B, c.to.at), da = unit(rotate(A, c.from.dir)), db = unit(rotate(B, c.to.dir));
    if (this.places) {
      const { side } = chainPivots(a, b, da, this.pitch, this.curve);
      const P = this.curve.points, H = this.curve.headings, e = this.places.array;
      for (let i = 0, o = 0; i + 1 < this.curve.count; i++, o += 16) {
        const x = H[i * 3], y = H[i * 3 + 1], z = H[i * 3 + 2];
        e[o] = x; e[o + 1] = y; e[o + 2] = z;
        e[o + 4] = side[0]; e[o + 5] = side[1]; e[o + 6] = side[2];
        e[o + 8] = y * side[2] - z * side[1]; e[o + 9] = z * side[0] - x * side[2]; e[o + 10] = x * side[1] - y * side[0];
        for (let k = 0; k < 3; k++) e[o + 12 + k] = (P[i * 3 + k] + P[i * 3 + 3 + k]) / 2;
        e[o + 15] = 1;
      }
      this.places.needsUpdate = true;
      return;
    }
    if (c.bend_radius) this.length = slidingTube(a, da, b, db, c.bend_radius, this.curve);
    else { this.cable!.solve(a, da, b, db, c.sag, this.curve); this.length = this.curve.measure(); }
    this.tube((c.width ?? 6) / 2);
  }

  /** Makes a cable this long from the next update on, mm. */
  set reach(mm: number) { this.cable!.total = mm; }

  /** Wraps a tube round the curve, carrying one side along so it doesn't twist. */
  private tube(r: number): void {
    const g = (this.object as THREE.Mesh).geometry, pos = g.getAttribute('position') as THREE.BufferAttribute, nor = g.getAttribute('normal') as THREE.BufferAttribute, old = g.getAttribute('before') as THREE.BufferAttribute;
    const p = pos.array as Float32Array, n = nor.array as Float32Array, P = this.curve.points, H = this.curve.headings;
    if (!this.first) (old.array as Float32Array).set(p);
    let [sx, sy, sz] = this.side, o = 0;
    for (let i = 0; i < this.curve.count; i++) {
      const hx = H[i * 3], hy = H[i * 3 + 1], hz = H[i * 3 + 2], d = sx * hx + sy * hy + sz * hz;
      sx -= d * hx; sy -= d * hy; sz -= d * hz;
      const l = Math.hypot(sx, sy, sz) || 1; sx /= l; sy /= l; sz /= l;
      const ux = hy * sz - hz * sy, uy = hz * sx - hx * sz, uz = hx * sy - hy * sx;
      for (let j = 0; j <= this.sides; j++, o += 3) {
        const c = COS[j], s = SIN[j], nx = sx * c + ux * s, ny = sy * c + uy * s, nz = sz * c + uz * s;
        n[o] = nx; n[o + 1] = ny; n[o + 2] = nz;
        p[o] = P[i * 3] + nx * r; p[o + 1] = P[i * 3 + 1] + ny * r; p[o + 2] = P[i * 3 + 2] + nz * r;
      }
    }
    if (this.first) { (old.array as Float32Array).set(p); this.first = false; }
    pos.needsUpdate = nor.needsUpdate = old.needsUpdate = true;
  }
}
const COS = Array.from({ length: 13 }, (_, i) => Math.cos((i / 12) * 2 * Math.PI)), SIN = Array.from({ length: 13 }, (_, i) => Math.sin((i / 12) * 2 * Math.PI));
