// The workshop around the toolhead: geometry from tools/room/build.py, and the light each lamp
// puts on it, baked ahead of time with one map per lamp so their balance can still change here.
// The bench ("near") gets the lamps live, for the toolhead's shadow and for reflections, and
// takes only bounced light from its maps. Everything else ("set") takes all its light from them.
import * as THREE from 'three/webgpu';
import { BenchSpool } from './bench-spool';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { T } from '../tsl';
import { areaLight, type AreaLight } from './lights';
import { look } from '../render/develop';
import { PrinterShade } from './printer-shade';
import { inside } from './inside';
import { pixelNoise } from '../materials/noise';
import layout from './room-lights.json';

const NAMES = ['window', 'lamp', 'bar'] as const;
type Name = (typeof NAMES)[number];

/** Color and brightness of each lamp. */
export type LightMood = Record<Name, { color: string; intensity: number }> & { exposure: number };

export const MOODS: Record<string, LightMood> = {
  day: { window: { color: '#eef2ff', intensity: 15 }, lamp: { color: '#ffd9b0', intensity: 30 }, bar: { color: '#fff3e2', intensity: 16 }, exposure: 1.16 },
  evening: { window: { color: '#8aa3dc', intensity: 3.6 }, lamp: { color: '#ffcf9b', intensity: 130 }, bar: { color: '#fff0dc', intensity: 60 }, exposure: 1.9 },
};

/**
 * Light that replaces what the surroundings would add, instead of joining it. The surroundings were
 * captured at the printer, so reflections far from it are dimmed where less light arrives.
 */
class BakedLight extends (THREE as any).LightingNode {
  /** `all`: there are no lamps besides it. Then their shine is given as if it came from all around. */
  constructor(private light: any, private all: boolean) { super(); }
  setup(builder: any) {
    const { irradiance, radiance } = builder.context, light = T.vec3(this.light).toVar();
    if (this.all) radiance.assign(radiance.mul(T.luminance(light).div(T.luminance(irradiance).max(1e-4)).min(1)).add(light.div(Math.PI)));
    irradiance.assign(light);
  }
}

/** A lamp's color, dimmed where the room itself stands in its way, or a clear panel does. */
class LampColor extends (THREE as any).Node {
  constructor(private tint: any, private channel: number) { super('vec3'); }
  setup(builder: any) {
    const mask = builder.material?.userData?.lampMask;
    if (!mask) return this.tint.mul(inside.left(inside.panels, builder));
    return this.tint.mul(T.texture(mask, T.uv(1)).element(this.channel));
  }
}

/** The back wall and all that hangs on it. The printer stands so close to it that the camera can't pass between
 * them, so when it goes there these step aside, as on a film set. */
const BACK = { z: -0.185, wall: -0.395, y: 0.3 };
/** What the walls give back of the light that reaches them. */
const PAINT = 0.3;
/** The room itself. The rest of what's around the bench melts away when the camera comes too close to it, m. */
const SHELL = /^(wall|floor|white paint)$/, CLOSE = 0.12, CLEAR = 0.26;

export class Room {
  /** From 0, where it belongs, to 1: how far the back wall is out of the way. */
  private aside = T.uniform(0);
  private walls: THREE.Mesh[] = [];
  /** What's seen past the edge of a wall that isn't there: the color the walls have on average. */
  readonly beyond = new THREE.Color(0, 0, 0);
  /** For each lamp, the light that reaches the walls on average. */
  private typical = NAMES.map(() => 0);
  readonly root = new THREE.Group();
  readonly lights: Record<Name, AreaLight>;
  mood: LightMood = MOODS.day;
  private tints = NAMES.map(() => T.uniform(new THREE.Color()));

  /** What the printer keeps from the walls. */
  readonly shade: PrinterShade;

  /** `casters` is the layer of what throws shadows. */
  constructor(casters: number) {
    this.root.name = 'room';
    this.lights = Object.fromEntries(NAMES.map((name, i) => {
      const spec = layout.lights.find((l) => l.name === name)!;
      const l = areaLight({ ...(spec as any), color: '#ffffff', intensity: 1 });
      (l as any).colorNode = new LampColor(this.tints[i], i);
      this.root.add(l, l.surface);
      return [name, l];
    })) as Record<Name, AreaLight>;
    this.shade = new PrinterShade(NAMES.map((n) => this.lights[n]), casters);
    this.setMood(this.mood);
  }

  /** The one on the bench. */
  readonly spool = new BenchSpool();

  async load(base = '/room/') {
    const hdr = new HDRLoader();
    // The three lamps' maps share one layered texture, because a material can only use 16 samplers.
    const maps = async (role: string) => {
      const layers = await Promise.all(NAMES.map((n) => hdr.loadAsync(`${base}${role}-${n}.hdr`)));
      const { width, height } = layers[0].image;
      const size = (layers[0].image.data as Uint16Array).length;
      const all = new Uint16Array(size * layers.length);
      layers.forEach((l, i) => { all.set(l.image.data as Uint16Array, size * i); l.dispose(); });
      const t = new THREE.DataArrayTexture(all, width, height, layers.length);
      t.format = THREE.RGBAFormat; t.type = THREE.HalfFloatType; t.colorSpace = THREE.LinearSRGBColorSpace;
      t.minFilter = t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
      if (role === 'set') this.typical = layers.map((_, i) => { let sum = 0, n = 0; for (let k = size * i; k < size * (i + 1); k += 4 * 61) { const v = THREE.DataUtils.fromHalfFloat(all[k + 1]); if (v > 0) { sum += v; n++; } } return n ? sum / n : 0; });
      return t;
    };
    const [gltf, mask, set, near] = await Promise.all([
      new GLTFLoader().loadAsync(`${base}room.glb`),
      new THREE.TextureLoader().loadAsync(`${base}near-mask.png`),
      maps('set'),
      maps('near'),
    ]);
    mask.flipY = false; mask.generateMipmaps = false; mask.minFilter = THREE.LinearFilter;
    const sum = (t: THREE.Texture, left = (light: any, _: number) => light) => NAMES.map((_, i) => left(T.texture(t, T.uv(1)).depth(i).rgb, i).mul(this.tints[i])).reduce((a: any, b: any) => a.add(b));
    const light = { set: sum(set, (l, i) => this.shade.left(l, i)), near: sum(near) }, walls: THREE.Mesh[] = [], all: THREE.Mesh[] = [];
    // The bench sees only the room's lamps: its materials have no texture slots left for more shadows.
    const none = T.lights([]), lamps = T.lights(NAMES.map((n) => this.lights[n]));
    const made = new Map<string, THREE.MeshStandardNodeMaterial>();
    const root = gltf.scene as unknown as THREE.Group;
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const role: 'set' | 'near' = (mesh.userData.role ?? mesh.parent?.userData.role) === 'near' ? 'near' : 'set';
      const from = mesh.material as THREE.MeshStandardMaterial;
      const key = `${role}|${from.uuid}`;
      let m = made.get(key);
      if (!m) {
        m = new THREE.MeshStandardNodeMaterial();
        THREE.MeshStandardMaterial.prototype.copy.call(m, from);
        for (const t of [m.map, m.normalMap, m.roughnessMap]) if (t) t.anisotropy = 8;
        // A new one each time: three.js takes a material's lights in the order they were made, and this one must
        // come after the surroundings, or their light is added instead of replaced.
        (m as any).setupLightMap = () => new BakedLight(light[role], role === 'set');
        if (role === 'set') {
          (m as any).lightsNode = none;
          const p = T.positionWorld, back = p.z.lessThan(BACK.z).and(p.y.greaterThan(BACK.y).or(p.z.lessThan(BACK.wall))).select(this.aside, 0);
          const gone = SHELL.test(from.name) ? back : back.max(T.smoothstep(CLOSE, CLEAR, T.distance(p, T.cameraPosition)).oneMinus());
          m.maskNode = pixelNoise(5).greaterThanEqual(gone);   // every pixel comes or goes at its own moment
        }
        else { (m as any).lightsNode = lamps; m.userData.lampMask = mask; }
        made.set(key, m);
      }
      mesh.material = m;
      mesh.castShadow = false;
      mesh.receiveShadow = role === 'near'; all.push(mesh); if (role === 'set') walls.push(mesh);
      mesh.userData.room = true;
      mesh.matrixAutoUpdate = false;
    });
    this.root.add(root); this.shade.cover(walls, all); this.walls = walls;
    const red: THREE.Mesh[] = []; root.traverse((o) => { if ((o as THREE.Mesh).isMesh && ((o as THREE.Mesh).material as THREE.Material).name === 'filament red') red.push(o as THREE.Mesh); });
    for (const m of red) this.spool.split(m);
    this.setMood(this.mood);   // now that it's known how bright the walls are
  }

  /** Moves the back wall out of the camera's way, or back. */
  makeWay(camera: THREE.Vector3) { this.aside.value = THREE.MathUtils.smoothstep(-camera.z, 0.20, 0.34); }

  private whole = new Map<THREE.Mesh, THREE.BufferGeometry>();
  /** Photo mode knows nothing of melting: for it, a back wall that's out of the way is taken off. */
  photoMode(on: boolean) {
    for (const [mesh, g] of this.whole) mesh.geometry = g;
    this.whole.clear();
    if (!on || this.aside.value < 0.5) return;
    const v = new THREE.Vector3();
    for (const mesh of this.walls) {
      const all = mesh.geometry, from = all.index!, at = all.attributes.position, kept: number[] = [];
      const back = (i: number) => { v.fromBufferAttribute(at, i).applyMatrix4(mesh.matrixWorld); return v.z < BACK.z && (v.y > BACK.y || v.z < BACK.wall); };
      for (let i = 0; i < from.count; i += 3) { const abc = [from.getX(i), from.getX(i + 1), from.getX(i + 2)]; if (!abc.every(back)) kept.push(...abc); }
      if (kept.length === from.count) continue;
      const g = new THREE.BufferGeometry(); for (const [k, a] of Object.entries(all.attributes)) g.setAttribute(k, a); g.setIndex(kept);
      this.whole.set(mesh, all); mesh.geometry = g;
    }
  }

  setMood(mood: LightMood) {
    this.mood = mood;
    look.exposure.value = mood.exposure;
    NAMES.forEach((name, i) => {
      const { color, intensity } = mood[name];
      const l = this.lights[name];
      l.color.set(color); l.intensity = intensity;
      this.tints[i].value.set(color).multiplyScalar(intensity);
      l.shown.value.copy(this.tints[i].value);
    });
    this.beyond.setRGB(0, 0, 0); this.tints.forEach((t, i) => this.beyond.add(t.value.clone().multiplyScalar(this.typical[i] * PAINT / Math.PI)));
  }

  /** Kept and drawn over: every material would be built anew for another one. */
  private reflections: THREE.Texture | null = null;
  private reflectionTarget: unknown = null;

  /** What the toolhead's surroundings look like from where it stands, for its reflections. */
  capture(renderer: THREE.WebGPURenderer, scene: THREE.Scene, at: THREE.Vector3, hide: THREE.Object3D[], keep?: THREE.Object3D) {
    const off = [...hide];
    scene.traverse((o) => { if (o.userData.liveOnly && o !== keep) off.push(o); });
    const were = off.map((o) => o.visible);
    off.forEach((o) => { o.visible = false; });
    scene.environment = null;
    const casting = NAMES.map((n) => this.lights[n].castShadow), aside = this.aside.value, { background } = scene; this.aside.value = 0; scene.background = null;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const target = (pmrem as any).fromScene(scene, 0, 0.02, 12, { size: 256, position: at, renderTarget: this.reflectionTarget });
    pmrem.dispose();
    NAMES.forEach((n, i) => { this.lights[n].castShadow = casting[i]; }); this.aside.value = aside; scene.background = background;
    off.forEach((o, i) => { o.visible = were[i]; });
    this.reflectionTarget = target; this.reflections = target.texture;
    scene.environment = this.reflections;
    scene.environmentIntensity = 1;
  }
}
