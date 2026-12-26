// Fans. Slow blades are drawn as blades. Once they move far enough in one drawn frame to flicker, a
// disc takes over that shows how much of the time a blade covers each spot: exact motion blur,
// worked out in the shader from how far the fan turned this frame.
import * as THREE from 'three/webgpu';
import { Fn, float, mix, positionLocal, smoothstep, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { smoothstep as ease, TAU } from '../math.ts';
import { isPathTraced } from '../../materials/noise.ts';
import type { Fan } from '../structure.ts';
import { MeshBuilder, join, type Point2 } from './mesh-builder.ts';

/** Share of a turn's spacing covered by a blade. */
const DUTY = { axial: 0.72, blower: 0.3 };

function bladeGeometry(f: Fan, hub: number, depth: number, n: number): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], idx: number[] = [], blower = f.kind === 'blower';
  const R = f.radius, U = blower ? 1 : 8, V = 6, r0 = blower ? hub : hub - 0.3;
  for (let b = 0; b < n; b++) for (const face of [1, -1]) {
    const first = pos.length / 3, at = (u: number, v: number): [number, number, number] => {
      if (blower) { // forward-curved vanes standing along the axis
        const r = r0 + (R - r0) * v, a = (b / n) * TAU + 0.34 * (1 - v) * (1 - v) * 0.6 + (face * 0.35) / r;
        return [r * Math.cos(a), r * Math.sin(a), (u - 0.5) * depth];
      }
      const r = r0 + (R - r0) * v, width = (DUTY.axial * TAU) / n, sweep = 0.35 * v * v;
      const a = (b / n) * TAU + (u - 0.5) * width + sweep, lift = (u - 0.5) * depth * 0.78 * (1 - 0.25 * v);
      return [r * Math.cos(a), r * Math.sin(a), lift + face * 0.4 * (1 - Math.abs(2 * u - 1) ** 3) - 0.3 * Math.sin(Math.PI * u)];
    };
    for (let i = 0; i <= U; i++) for (let j = 0; j <= V; j++) {
      const u = i / U, v = j / V, p = at(u, v), e = 1e-3, pu = at(u + e, v), pv = at(u, v + e);
      const a = [pu[0] - p[0], pu[1] - p[1], pu[2] - p[2]], c = [pv[0] - p[0], pv[1] - p[1], pv[2] - p[2]];
      const x = (a[1] * c[2] - a[2] * c[1]) * face, y = (a[2] * c[0] - a[0] * c[2]) * face, z = (a[0] * c[1] - a[1] * c[0]) * face, l = Math.hypot(x, y, z) || 1;
      const flip = blower ? 1 : -1;
      pos.push(...p); nor.push((x / l) * flip, (y / l) * flip, (z / l) * flip);
    }
    const flip = (face > 0) !== blower;
    for (let i = 0; i < U; i++) for (let j = 0; j < V; j++) {
      const o = first + i * (V + 1) + j, q = o + V + 1;
      if (flip) idx.push(o, o + 1, q, q, o + 1, q + 1); else idx.push(o, q, o + 1, q, q + 1, o + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}

export class FanMesh {
  readonly fan: Fan;
  /** Turns with the fan. CAD blades go in here. */
  readonly rotor = new THREE.Group();
  readonly disc: THREE.Mesh;
  readonly blades: number;
  private readonly bladeMesh: THREE.Mesh | null = null;
  private readonly cad: THREE.Object3D[] = [];
  private readonly sweep = uniform(0);
  private readonly angle = uniform(0);
  private readonly show = uniform(0);
  private last = NaN;

  constructor(fan: Fan, material: THREE.Material, plain: boolean) {
    this.fan = fan;
    const n = this.blades = fan.blades ?? 7, hub = fan.hub_radius ?? fan.radius * 0.5, depth = fan.depth ?? 8;
    this.rotor.name = `fan rotor:${fan.id}`;
    if (plain) {
      const cap: Point2[] = [[0, depth * 0.5], [hub - 1, depth * 0.5], [hub - 0.3, depth * 0.5 - 0.3], [hub, depth * 0.5 - 1], [hub, -depth * 0.4]];
      const parts = [new MeshBuilder().lathe([...cap].reverse(), 48).build()];
      if (fan.kind === 'blower') parts.push(new MeshBuilder().lathe([[hub, -depth * 0.5], [fan.radius, -depth * 0.5], [fan.radius, -depth * 0.5 + 0.6], [hub, -depth * 0.5 + 0.6]] as Point2[], 48).build());
      const hubMesh = new THREE.Mesh(join(parts), material);
      hubMesh.castShadow = hubMesh.receiveShadow = true;
      // A label, so the hub's own turning shows.
      const label = new THREE.Mesh(new THREE.CircleGeometry(hub * 0.8, 40), this.labelMaterial());
      label.position.z = depth * 0.5 + 0.05;
      this.bladeMesh = new THREE.Mesh(bladeGeometry(fan, hub, depth, n), material);
      this.bladeMesh.castShadow = this.bladeMesh.receiveShadow = true;
      this.rotor.add(hubMesh, label, this.bladeMesh);
    }
    const ring = new THREE.RingGeometry(hub, fan.radius, 72, 1);
    this.disc = new THREE.Mesh(ring, this.discMaterial(hub, material));
    this.disc.position.z = depth * 0.1; this.disc.visible = false; this.disc.renderOrder = 2;
    this.disc.name = `fan blur:${fan.id}`;
  }

  /** The hub's label, smeared round by as much as the fan turns in a frame. */
  private labelMaterial(): THREE.MeshStandardNodeMaterial {
    const m = new THREE.MeshStandardNodeMaterial({ color: 0x24272b, roughness: 0.5 }), map = labelTexture();
    m.name = 'fan label';
    if (map) m.colorNode = Fn((_: unknown, builder: any) => {
      if (isPathTraced(builder)) return (texture(map, uv() as any) as any).rgb;   // a photo stops the fans
      const p = uv().sub(0.5) as any, sum = vec3(0).toVar() as any, wide = this.sweep.min(TAU), TAPS = 24;
      for (let i = 0; i < TAPS; i++) {
        const a = wide.mul((i + 0.5) / TAPS - 0.5) as any, c = a.cos(), s = a.sin();
        sum.addAssign((texture(map, vec2(p.x.mul(c).sub(p.y.mul(s)), p.x.mul(s).add(p.y.mul(c))).add(0.5) as any) as any).rgb);
      }
      return sum.div(TAPS);
    })() as any;
    return m;
  }

  /** Uses CAD blades instead of made-up ones. */
  useCad(node: THREE.Object3D): void { this.cad.push(node); if (this.bladeMesh) this.rotor.remove(this.bladeMesh); }

  private discMaterial(hub: number, like: THREE.Material): THREE.MeshStandardNodeMaterial {
    const f = this.fan, n = this.blades, duty = DUTY[f.kind ?? 'axial'];
    const base = (like as THREE.MeshStandardMaterial).color?.clone() ?? new THREE.Color(0x101113);
    const m = new THREE.MeshStandardNodeMaterial({ color: base, roughness: 0.6, metalness: 0, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    m.name = 'fan blur';
    const cover = Fn(() => {
      const p = positionLocal as any, r = p.xy.length(), v = r.sub(hub).div(f.radius - hub).clamp(0, 1);
      const sweepBack = f.kind === 'blower' ? float(0) : v.mul(v).mul(0.35);
      const x = p.y.atan(p.x).sub(this.angle).sub(sweepBack).mul(n / TAU).add(duty / 2) as any;
      // How much of [x - w/2, x + w/2] lies under a blade, blades being 0..duty of every 1.
      const w = this.sweep.mul(n / TAU).mul(1.6).max(0.02) as any;
      const area = (q: any) => q.floor().mul(duty).add(q.fract().min(duty));
      const share = area(x.add(w.mul(0.5))).sub(area(x.sub(w.mul(0.5)))).div(w);
      const even = smoothstep(0.3, 0.6, this.sweep.mul(n / TAU));
      return mix(share, float(duty), even).mul(mix(float(1), float(0.86), v));
    });
    const c = cover().toVar() as any;
    m.opacityNode = c.mul(this.show) as any;
    m.colorNode = vec3(base.r, base.g, base.b).mul(mix(float(1.35), float(0.9), c)) as any;
    return m;
  }

  /** `turn` is the fan's angle in radians. */
  update(turn: number, jump: boolean): void {
    const moved = jump || Number.isNaN(this.last) ? 0 : Math.abs(turn - this.last);
    this.last = turn;
    const a = (this.fan.turns ?? 1) * turn;
    this.rotor.rotation.z = a % TAU;
    const pitches = (moved * this.blades) / TAU, blur = ease(0.12, 0.3, pitches);
    this.sweep.value = moved; this.angle.value = a % TAU; this.show.value = blur;
    this.disc.visible = blur > 0.01;
    const solid = blur < 0.99;
    if (this.bladeMesh) this.bladeMesh.visible = solid;
    for (const o of this.cad) o.visible = solid;
  }
}

let label: THREE.CanvasTexture | null = null;
function labelTexture(): THREE.CanvasTexture | null {
  if (label || typeof document === 'undefined') return label;
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#24272b'; g.fillRect(0, 0, 256, 256); g.fillStyle = '#b4b8bd'; g.textAlign = 'center';
  g.font = '700 40px Arial'; g.fillText('SIM FAN', 128, 100); g.font = '28px Arial'; g.fillText('DC 24 V', 128, 145); g.fillText('0.08 A', 128, 180);
  g.fillRect(48, 112, 160, 3);
  label = new THREE.CanvasTexture(c); label.colorSpace = THREE.SRGBColorSpace; label.anisotropy = 8;
  return label;
}
