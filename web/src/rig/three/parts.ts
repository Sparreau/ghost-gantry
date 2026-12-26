// Lights, screens and hot parts: things that change how they look rather than where they are.
import * as THREE from 'three/webgpu';
import { Fn, float, mix, smoothstep, texture, uniform, uv, vec2, vec3 } from 'three/tsl';
import { pixelSpan } from '../../materials/noise.ts';
import type { DisplayPicture, RGBW } from '../../live/protocol.ts';
import { cross, unit } from '../math.ts';
import type { Display, Hot, Light, V3 } from '../structure.ts';

/** Turns a flat shape's Z to face `normal`, with `up` as its top. */
export function face(o: THREE.Object3D, at: V3, normal: V3, up?: V3): void {
  const n = unit(normal);
  const x = unit(up ? cross(up, n) : Math.abs(n[2]) < 0.9 ? cross([0, 0, 1], n) : cross([0, 1, 0], n)), y = cross(n, x);
  o.matrixAutoUpdate = false;
  o.matrix.set(x[0], y[0], n[0], at[0], x[1], y[1], n[1], at[1], x[2], y[2], n[2], at[2], 0, 0, 0, 1);
}

const linear = (v: number) => (v <= 0 ? 0 : (v / 255) ** 1.4); // LEDs are driven by pulse width, but look brighter than that when dim

export class LightPart {
  readonly light: Light;
  readonly mesh: THREE.Mesh;
  /** Linear color, 0 to 1 a channel, for a scene that adds real light sources. */
  readonly color = new THREE.Color(0);
  /** Set by hand to make LEDs brighter or dimmer in the scene. */
  gain = 6;
  private readonly materials: THREE.MeshStandardNodeMaterial[] = [];

  constructor(light: Light, plain: boolean) {
    this.light = light;
    const [w, h] = light.size ?? [5, 5], m = new THREE.MeshStandardNodeMaterial({ color: 0xd8d8d2, roughness: 0.35 });
    m.name = 'led';
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
    this.mesh.name = `led:${light.stream}[${light.index ?? 0}]`; this.mesh.visible = plain;
    face(this.mesh, light.center, light.normal ?? [0, 0, 1]);
    this.materials.push(m);
  }
  useCad(node: THREE.Object3D): void { this.mesh.visible = false; for (const m of ownMaterials(node)) this.materials.push(m); }

  update(leds: Record<string, RGBW[]>): void {
    const v = leds[this.light.stream]?.[this.light.index ?? 0];
    if (!v) this.color.setRGB(0, 0, 0);
    else { const w = linear(v[3]); this.color.setRGB(linear(v[0]) + w, linear(v[1]) + w * 0.92, linear(v[2]) + w * 0.78); }
    for (const m of this.materials) { m.emissive.copy(this.color); m.emissiveIntensity = this.gain; }
  }
}

export class DisplayPart {
  readonly display: Display;
  readonly mesh: THREE.Mesh;
  private readonly tex: THREE.DataTexture;
  private readonly glow = uniform(new THREE.Color(0.2, 0.3, 0.6));
  /** Off until a simulator says otherwise. */
  private readonly on = uniform(0);
  private readonly material: THREE.MeshStandardNodeMaterial;
  private last = '';

  constructor(d: Display) {
    this.display = d;
    this.tex = new THREE.DataTexture(new Uint8Array(128 * 64 * 4), 128, 64);
    this.tex.magFilter = THREE.LinearFilter; this.tex.minFilter = THREE.LinearMipmapLinearFilter; this.tex.generateMipmaps = true; this.tex.anisotropy = 8;
    const m = this.material = new THREE.MeshStandardNodeMaterial({ roughness: 0.07, metalness: 0 });
    m.name = 'lcd';
    m.colorNode = vec3(0.012, 0.014, 0.02);
    m.emissiveNode = Fn(() => {
      // Square dots with thin gaps close up; an ordinary smooth picture from further away.
      const p = vec2(uv()).mul(vec2(128, 64)) as any, cell = p.fract().sub(0.5).abs(), wide = vec2(pixelSpan(p.x) as any, pixelSpan(p.y) as any).length();
      const dot = smoothstep(0.5, float(0.42).sub(wide.mul(0.5)), cell.x.max(cell.y)), grid = mix(dot, float(0.84), smoothstep(0.25, 0.6, wide));
      const near = texture(this.tex, p.floor().add(0.5).div(vec2(128, 64)) as any).r, far = texture(this.tex, uv() as any).r;
      const lit = mix(near, far, smoothstep(0.25, 0.6, wide)).mul(grid);
      // Bright dots on a field of the same color, as the Mini 12864's panel shows them.
      return (this.glow as any).mul(mix(float(0.16), float(1), lit)).add(vec3(0.5).mul(lit).mul((this.glow as any).length())).mul(this.on);
    })() as any;
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(d.size[0], d.size[1]), m);
    this.mesh.name = `display:${d.id}`;
    face(this.mesh, d.center, d.normal, d.up);
  }

  update(pictures: Record<string, DisplayPicture>, leds: Record<string, RGBW[]>): void {
    const p = pictures[this.display.id], b = this.display.backlight, c = b ? leds[b.stream]?.[b.index ?? 0] : undefined;
    if (c) this.glow.value.setRGB(linear(c[0]), linear(c[1]), linear(c[2]));
    this.on.value = p && p.on ? 1 : 0;
    if (!p || p.pixels === this.last) return;
    this.last = p.pixels;
    if (this.tex.image.width !== p.width || this.tex.image.height !== p.height) return; // other sizes: not drawn yet
    const D = this.tex.image.data as Uint8Array, stride = Math.ceil(p.width / 8);
    for (let y = 0; y < p.height; y++) for (let x = 0; x < stride; x++) {
      const v = parseInt(p.pixels.substr((y * stride + x) * 2, 2), 16);
      // Textures count rows from the bottom.
      for (let i = 0, o = ((p.height - 1 - y) * p.width + x * 8) * 4; i < 8; i++, o += 4) D[o] = D[o + 1] = D[o + 2] = D[o + 3] = v & (128 >> i) ? 255 : 0;
    }
    this.tex.needsUpdate = true;
  }
}

/** `real`: metal at 250 C looks the same as cold metal. `shown`: a warm tint that says "hot". */
export type HeatStyle = 'real' | 'shown';
const HOT = { nozzle: 1, heater: 0.28, bed: 0.05, other: 0.4 };

export class HotPart {
  readonly hot: Hot;
  private readonly materials: { m: THREE.MeshStandardNodeMaterial; color: THREE.Color; emissive: THREE.Color; strength: number }[] = [];
  private last = NaN;
  constructor(hot: Hot) { this.hot = hot; }
  use(node: THREE.Object3D): void {
    for (const m of ownMaterials(node)) this.materials.push({ m, color: m.color.clone(), emissive: m.emissive.clone(), strength: m.emissiveIntensity });
  }
  update(temps: Record<string, number>, style: HeatStyle): void {
    const T = temps[this.hot.stream] ?? 25, key = style === 'shown' ? T : -T;
    if (Math.abs(key - this.last) < 0.25) return;
    this.last = key;
    const shown = style === 'shown' ? Math.min(1, Math.max(0, (T - 45) / (this.hot.part === 'bed' ? 75 : 230))) : 0;
    // Real metal starts to glow at about 525 C.
    const red = Math.min(1, Math.max(0, (T - 525) / 400));
    for (const e of this.materials) {
      const k = shown ** 1.6 * HOT[this.hot.part];
      e.m.emissive.copy(e.emissive).multiplyScalar(e.strength);
      e.m.emissive.r += k * 1.0 + red * 3; e.m.emissive.g += k * (0.13 + 0.12 * shown) + red * 0.7; e.m.emissive.b += k * 0.02;
      e.m.emissiveIntensity = 1;
      // Hot brass and steel straw a little, which stays believable at any style.
      const straw = this.hot.part === 'bed' ? 0 : Math.min(1, Math.max(0, (T - 180) / 150)) * 0.12;
      e.m.color.copy(e.color).multiply(STRAW.setRGB(1, 1 - straw * 0.5, 1 - straw));
    }
  }
}
const STRAW = new THREE.Color();

/** Gives a node's meshes materials of their own, so changing one part doesn't change others. */
function ownMaterials(node: THREE.Object3D): THREE.MeshStandardNodeMaterial[] {
  const out: THREE.MeshStandardNodeMaterial[] = [], seen = new Map<THREE.Material, THREE.Material>();
  node.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const swap = (m: THREE.Material) => {
      let c = seen.get(m);
      if (!c) { c = m.clone(); seen.set(m, c); if ('emissive' in c) out.push(c as THREE.MeshStandardNodeMaterial); }
      return c;
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
  });
  return out;
}
