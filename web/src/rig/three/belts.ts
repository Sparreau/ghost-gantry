// Draws belts with real teeth. The path is sent to the graphics card each frame as a short list of
// runs and arcs, and every vertex finds its own place along it, so 5,000 moving teeth cost the
// processor almost nothing.
//
// A tooth that moves more than a quarter of its spacing in one drawn frame starts to smear, and by
// 0.6 of it the belt shows an even, average surface. Otherwise fast belts would seem to crawl or run
// backward, as wagon wheels do in films.
import * as THREE from 'three/webgpu';
import { Fn, If, Loop, attribute, float, int, mix, positionGeometry, positionPrevious, normalLocal, smoothstep, texture, uniformArray, varyingProperty, vec2, vec3, normalGeometry, uv } from 'three/tsl';
import { SEGMENT } from '../belt-path.ts';
import type { BeltState, Kinematics } from '../kinematics.ts';
import { GT2 } from '../structure.ts';

const TEETH = 16; // in one chunk
/** One tooth: distance from its middle, height from 0 to 1. */
const PROFILE: [number, number][] = [[-1, 0], [-0.72, 0], [-0.62, 0.12], [-0.54, 0.42], [-0.45, 0.72], [-0.3, 0.94], [0, 1], [0.3, 0.94], [0.45, 0.72], [0.54, 0.42], [0.62, 0.12], [0.72, 0]];
const COARSE: [number, number][] = [[-1, 0], [-0.62, 0.05], [-0.42, 0.9], [0.42, 0.9], [0.62, 0.05]];
const HEAD = 5; // vec4s per belt before its path
const SPARE = 2; // teeth beyond an open belt's length, for when its teeth sit back a little

function chunk(profile: [number, number][], width: number): THREE.BufferGeometry {
  const land = GT2.pitch_line, back = -(GT2.thickness - GT2.tooth_height - GT2.pitch_line), half = width / 2;
  const columns: [number, number][] = [];
  for (let t = 0; t < TEETH; t++) for (const [x, h] of profile) columns.push([t * GT2.pitch + x, h]);
  columns.push([TEETH * GT2.pitch - 1, 0]);
  const pos: number[] = [], nor: number[] = [], flat: number[] = [], uvs: number[] = [], idx: number[] = [];
  const v = (s: number, h: number, w: number, n: [number, number, number], f: number) => { pos.push(s, h, w); nor.push(...n); flat.push(f); uvs.push(s, w / width + 0.5); return pos.length / 3 - 1; };
  let last: number[] | null = null;
  const bevel = 0.12;
  columns.forEach(([s, h], i) => {
    const p = columns[Math.max(0, i - 1)], q = columns[Math.min(columns.length - 1, i + 1)];
    const dy = (q[1] - p[1]) * GT2.tooth_height, dx = q[0] - p[0], l = Math.hypot(dx, dy) || 1;
    const n: [number, number, number] = [-dy / l, dx / l, 0], top = land + h * GT2.tooth_height;
    // Tooth face, back, and the two cut edges. The third number of `position` runs across the belt.
    const row = [
      v(s, top, -half, n, 1), v(s, top, half, n, 1),
      v(s, back, half - bevel, [0, -1, 0], 0), v(s, back, -half + bevel, [0, -1, 0], 0),
      v(s, top, half, [0, 0, 1], 1), v(s, back + bevel, half, [0, -0.3, 0.95], 0),
      v(s, back + bevel, -half, [0, -0.3, -0.95], 0), v(s, top, -half, [0, 0, -1], 1),
      v(s, back + bevel, half, [0, -0.7, 0.7], 0), v(s, back, half - bevel, [0, -0.7, 0.7], 0),
      v(s, back, -half + bevel, [0, -0.7, -0.7], 0), v(s, back + bevel, -half, [0, -0.7, -0.7], 0),
    ];
    if (last) for (let k = 0; k < row.length; k += 2) idx.push(last[k], last[k + 1], row[k + 1], last[k], row[k + 1], row[k]);
    last = row;
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('toothFace', new THREE.Float32BufferAttribute(flat, 1));
  g.setIndex(idx);
  return g;
}

/** The maker's print on a belt's back, 96 mm a repeat. */
function printTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 2048; c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#fff'; g.font = '600 62px Arial, sans-serif'; g.textBaseline = 'middle';
  g.fillText('GT2  2M', 60, 66);
  g.fillText('SIMULATED', 1130, 66);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping; t.anisotropy = 8; t.generateMipmaps = true;
  return t;
}
let print: THREE.CanvasTexture | null | undefined;
/** Rubber with the maker's print. `at`: how far along in repeats and across, `ink`: how much of it shows. */
const rubber = (at: any, ink: any) => mix(vec3(0.0075, 0.0075, 0.0085), vec3(0.36, 0.37, 0.38), (texture(print!, at) as any).r.mul(ink).mul(0.8)) as any;

/** For `bake()`: the same rubber on ordinary triangles. */
export function bakedRubber(): THREE.Material {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.82, color: 0x141416 });
  print ??= printTexture(); if (print) m.colorNode = rubber(uv(), float(1));
  return m;
}

interface Entry { state: BeltState; index: number; head: number; chunks: number; pitches: number; stretch: number; width: number }

/** Belts that lie in one body's axes: one draw call for each belt width and level of detail. */
export class BeltMeshes {
  readonly group = new THREE.Group();
  readonly material: THREE.MeshStandardNodeMaterial;
  private readonly entries: Entry[] = [];
  private readonly data: THREE.Vector4[] = [];
  private readonly before: THREE.Vector4[] = [];
  private readonly layers: { mesh: THREE.Mesh; geometry: THREE.InstancedBufferGeometry; ids: THREE.InstancedBufferAttribute; width: number; fine: boolean; most: number }[] = [];
  private fresh = true;

  constructor(belts: BeltState[], name: string) {
    this.group.name = `belts:${name}`;
    belts.forEach((state, index) => {
      const pitch = state.belt.pitch ?? GT2.pitch;
      const pitches = state.path.closed ? Math.round(state.restLength / pitch) : state.restLength / pitch + SPARE;
      const e: Entry = {
        state, index, head: this.data.length, pitches, chunks: Math.ceil(pitches / TEETH - 1e-6), width: state.belt.width,
        stretch: state.stretch,
      };
      const room = HEAD + (state.path.segments.length / SEGMENT) * 2;
      for (let i = 0; i < room; i++) { this.data.push(new THREE.Vector4()); this.before.push(new THREE.Vector4()); }
      this.entries.push(e);
      const [o, u, v, n] = [state.origin, state.u, state.v, state.normal], left = state.belt.teeth_side === 'left' ? 1 : -1;
      this.data[e.head].set(o[0], o[1], o[2], 0);
      this.data[e.head + 1].set(u[0], u[1], u[2], 0);
      this.data[e.head + 2].set(v[0], v[1], v[2], 0);
      this.data[e.head + 3].set(n[0], n[1], n[2], e.stretch);
      this.data[e.head + 4].set(left, pitches * GT2.pitch, state.path.closed ? 1 : 0, 0);
    });
    this.write();
    this.before.forEach((b, i) => b.copy(this.data[i]));

    this.material = this.makeMaterial();
    for (const width of new Set(this.entries.map((e) => e.width))) for (const fine of [true, false]) {
      const g = new THREE.InstancedBufferGeometry().copy(chunk(fine ? PROFILE : COARSE, width) as THREE.InstancedBufferGeometry);
      const most = this.entries.filter((e) => e.width === width).reduce((a, e) => a + e.chunks, 0);
      const ids = new THREE.InstancedBufferAttribute(new Float32Array(most * 2), 2);
      g.setAttribute('chunk', ids);
      g.instanceCount = 0;
      const mesh = new THREE.Mesh(g, this.material);
      mesh.frustumCulled = false; mesh.castShadow = mesh.receiveShadow = true;
      mesh.name = `belt ${width} mm ${fine ? 'near' : 'far'}`;
      this.layers.push({ mesh, geometry: g, ids, width, fine, most });
      this.group.add(mesh);
    }
    this.detail(null);
  }

  private makeMaterial(): THREE.MeshStandardNodeMaterial {
    const now = uniformArray(this.data, 'vec4') as any, then = uniformArray(this.before, 'vec4') as any;
    const blurOut = varyingProperty('float', 'beltBlur') as any;
    const along = varyingProperty('float', 'beltAlong') as any;
    const m = new THREE.MeshStandardNodeMaterial({ color: 0x141416, roughness: 0.82, metalness: 0 });
    m.name = 'belt rubber';
    m.positionNode = Fn((_: unknown, builder: any) => {
      const c = attribute('chunk', 'vec2') as any, g = positionGeometry as any, tooth = attribute('toothFace', 'float') as any;
      const head = int(c.y).toVar();
      const locate = (list: any, tag: string) => {
        const h0 = list.element(head), h1 = list.element(head.add(1)), h2 = list.element(head.add(2)), h3 = list.element(head.add(3)), h4 = list.element(head.add(4));
        const whole = h1.w, flat = c.x.add(g.x).clamp(0, h4.y);
        const s = flat.mul(h3.w).add(h2.w).toVar(`s${tag}`);
        s.assign(h4.z.greaterThan(0.5).select(s.sub(s.div(whole).floor().mul(whole)), s.clamp(0, whole)));
        const at = head.add(HEAD).toVar(`at${tag}`);
        Loop({ start: int(1), end: int(h0.w), type: 'int', condition: '<' } as any, ({ i }: any) => {
          const k = head.add(HEAD).add(i.mul(2));
          If(s.greaterThanEqual(list.element(k).w), () => { at.assign(k); });
        });
        const A = list.element(at).toVar(`A${tag}`), B = list.element(at.add(1)).toVar(`B${tag}`);
        const d = s.sub(A.w), curved = A.z.notEqual(0), r = curved.select(A.z, float(1)), a = B.x.add(d.div(r));
        const round = vec2(a.cos(), a.sin());
        const p = curved.select(A.xy.add(round.mul(r.abs())), A.xy.add(B.xy.mul(d))).toVar(`p${tag}`);
        const t = curved.select(vec2(round.y.negate(), round.x).mul(r.sign()), B.xy).toVar(`t${tag}`);
        return { p, t, h0, h1, h2, h3, h4 };
      };
      const N = locate(now, 'Now'), P = locate(then, 'Then');
      const u = N.h1.xyz, v = N.h2.xyz, n = N.h3.xyz, side = N.h4.x;
      const world = (q: any) => u.mul(q.x).add(v.mul(q.y));
      const moved = N.p.sub(P.p).length().div(GT2.pitch);
      const blur = smoothstep(0.25, 0.6, moved).toVar();
      blurOut.assign(blur); along.assign(c.x.add(g.x));
      const height = mix(g.y, float(GT2.pitch_line + GT2.tooth_height * 0.5), blur.mul(tooth));
      const put = (q: any) => {
        const inward = vec2(q.t.y.negate(), q.t.x).mul(side);
        return N.h0.xyz.add(world(q.p)).add(world(inward).mul(height)).add(n.mul(g.z).mul(side));
      };
      const ng = normalGeometry as any;
      const level = tooth.greaterThan(0.5).and(ng.z.abs().lessThan(0.5));
      const flatN = level.select(vec3(0, 1, 0), ng), nn = mix(ng, flatN, blur) as any;
      const inward = vec2(N.t.y.negate(), N.t.x).mul(side);
      const turned = world(N.t).mul(nn.x).add(world(inward).mul(nn.y)).add(n.mul(nn.z).mul(side)).normalize();
      (normalLocal as any).assign(turned);
      if (builder.needsPreviousData()) (positionPrevious as any).assign(put(P));
      return put(N);
    })() as any;

    print ??= printTexture();
    if (print) {
      const w = uv() as any;
      const isBack = (attribute('toothFace', 'float') as any).lessThan(0.5);
      const strength = isBack.select(float(1), float(0)).mul(float(1).sub(blurOut));
      m.colorNode = rubber(vec2(along.div(96), w.y.mul(1.25).sub(0.125)), strength);
    }
    return m;
  }

  /** Splits belts into near and far pieces. `camera` in the body's own axes, mm; null for all near. */
  detail(camera: THREE.Vector3 | null, reach = 420): void {
    const at: [number, number, number, number] = [0, 0, 0, 0];
    for (const L of this.layers) L.geometry.instanceCount = 0;
    for (const e of this.entries) {
      const S = e.state;
      for (let c = 0; c < e.chunks; c++) {
        let near = true;
        if (camera) {
          S.path.at(Math.min(S.path.length, (c + 0.5) * TEETH * GT2.pitch * e.stretch + S.travel), at);
          const o = S.origin, x = o[0] + S.u[0] * at[0] + S.v[0] * at[1], y = o[1] + S.u[1] * at[0] + S.v[1] * at[1], z = o[2] + S.u[2] * at[0] + S.v[2] * at[1];
          near = (x - camera.x) ** 2 + (y - camera.y) ** 2 + (z - camera.z) ** 2 < reach * reach;
        }
        const L = this.layers.find((q) => q.width === e.width && q.fine === near)!;
        const i = L.geometry.instanceCount++;
        L.ids.array[i * 2] = c * TEETH * GT2.pitch; L.ids.array[i * 2 + 1] = e.head;
      }
    }
    for (const L of this.layers) { L.mesh.visible = L.geometry.instanceCount > 0; L.ids.needsUpdate = true; }
  }

  private write(): void {
    for (const e of this.entries) {
      const { path, travel } = e.state, D = this.data, h = e.head, S = path.segments;
      D[h].w = path.segmentCount; D[h + 1].w = path.length; D[h + 2].w = travel % path.length;
      for (let i = 0; i < path.segmentCount; i++) {
        const o = i * SEGMENT, k = h + HEAD + i * 2;
        D[k].set(S[o], S[o + 1], S[o + 2], S[o + 3]);
        D[k + 1].set(S[o + 4], S[o + 5], 0, S[o + 7]);
      }
    }
  }

  /** Call after the kinematics have been solved. `jump` when time skipped: don't smear across it. */
  update(jump: boolean): void {
    if (!jump && !this.fresh) for (let i = 0; i < this.data.length; i++) this.before[i].copy(this.data[i]);
    this.write();
    if (jump || this.fresh) for (let i = 0; i < this.data.length; i++) this.before[i].copy(this.data[i]);
    // A loop's travel wraps round to zero now and then, and an open belt's goes back a whole tooth.
    // Keep the last value on the same lap, or the same tooth.
    for (const e of this.entries) {
      const a = this.data[e.head + 2].w, b = this.before[e.head + 2], L = e.state.path.closed ? this.data[e.head + 1].w : e.state.belt.pitch ?? GT2.pitch;
      b.w += L * Math.round((a - b.w) / L);
    }
    this.fresh = false;
  }

  /** Plain triangles of the belts as they are now, for the path tracer. */
  bake(): THREE.BufferGeometry {
    const pos: number[] = [], nor: number[] = [], print: number[] = [], idx: number[] = [], at: [number, number, number, number] = [0, 0, 0, 0];
    for (const e of this.entries) {
      const S = e.state, g = chunk(PROFILE, e.width), P = g.getAttribute('position'), N = g.getAttribute('normal'), W = g.getAttribute('uv'), T = g.getAttribute('toothFace'), side = S.belt.teeth_side === 'left' ? 1 : -1;
      for (let c = 0; c < e.chunks; c++) {
        const o = pos.length / 3;
        for (let i = 0; i < P.count; i++) {
          const flat = Math.min(e.pitches * GT2.pitch, Math.max(0, c * TEETH * GT2.pitch + P.getX(i)));
          const s = flat * e.stretch + S.travel;
          S.path.at(S.path.closed ? s : Math.min(S.path.length, Math.max(0, s)), at);
          const h = P.getY(i), w = P.getZ(i) * side, ix = -at[3] * side, iy = at[2] * side, x = at[0] + ix * h, y = at[1] + iy * h;
          print.push(flat / 96, T.getX(i) < 0.5 ? W.getY(i) * 1.25 - 0.125 : 2);   // the print is on the back only
          const nx = at[2] * N.getX(i) + ix * N.getY(i), ny = at[3] * N.getX(i) + iy * N.getY(i), nw = N.getZ(i) * side;
          for (let k = 0; k < 3; k++) { pos.push(S.origin[k] + S.u[k] * x + S.v[k] * y + S.normal[k] * w); nor.push(S.u[k] * nx + S.v[k] * ny + S.normal[k] * nw); }
        }
        for (let i = 0; i < g.index!.count; i++) idx.push(g.index!.getX(i) + o);
      }
      g.dispose();
    }
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    out.setAttribute('uv', new THREE.Float32BufferAttribute(print, 2));
    out.setIndex(idx);
    return out;
  }

  /** Bodies that carry belts, with their belts. */
  static group(k: Kinematics): Map<string, BeltState[]> {
    const out = new Map<string, BeltState[]>();
    for (const b of k.belts) { const l = out.get(b.belt.body) ?? []; l.push(b); out.set(b.belt.body, l); }
    return out;
  }
}
