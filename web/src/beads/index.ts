// Draws a 3D print made of millions of plastic beads, in three.js with WebGPU.
//
//   const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
//   const device = await requestBeadDevice(adapter);          // allows buffers over 128 MB
//   const renderer = new WebGPURenderer({ device });
//   await renderer.init();
//
//   const beads = createBeads(renderer, { capacity: 1_500_000 });
//   beads.object.scale.setScalar(0.001);                      // mm to scene units...
//   beads.object.rotation.x = -Math.PI / 2;                   // ...and Z up to Y up
//   scene.add(beads.object);
//   beads.setLight(sun);                                      // a DirectionalLight, castShadow on
//
//   beads.append(records, first);                             // 32-byte records and the first one's index
//   beads.clear();                                            // new plate: numbering starts at 0 again
//   beads.setVisibleCount(n);                                 // replay: only the first n beads
//   beads.setVisibleCount();                                  // back to live
//   beads.setVisibleLayers(0, 120);                           // inclusive; beads.layers has heights
//   beads.setVisibleLayers();                                 // everything, following new beads
//   beads.colorBy('tool' | 'kind' | 'temperature');
//   beads.setMarks(misses);  beads.colorBy('miss');           // compared with a model: see ../compare
//   beads.setToolColor(0, '#0080ff', 0.4);                    // color, how much light passes through
//   beads.setToolColor(16, '#404040');                        // 16 to 255: mixed colors (`mixes`)
//   const hit = await beads.pick(x, y);                       // drawing-buffer pixels; null if none
//   bed.material.receivedShadowNode = beads.shadowFor();      // beads shade other objects
//   beads.dispose();
//
// How it works. A vertex shader builds each bead straight from its 32-byte record, so there are no
// meshes to make, store or rebuild: adding a bead is one small copy, and moving the layer slider
// changes two numbers. Each frame:
//   1. draw the beads that were visible last frame, writing only bead number and depth;
//   2. from that depth, a compute shader skips every bead that is hidden, off screen or falls
//      between pixels, and draws the few that came into view;
//   3. a compute shader works out each pixel's exact surface once: normal, joints, grooves, shadow;
//   4. `object`, a full-screen triangle in the scene, hands those pixels to three.js as an ordinary
//      physical material with correct depth, so scene lights, reflections, ambient occlusion and
//      anti-aliasing all apply.
// So the cost follows the number of pixels, not the number of beads.
//
// Speed isn't in the bead record, so it can't be colored by yet.

import {
  Color, DepthTexture, DirectionalLight, ExternalTexture, FloatType, HalfFloatType, Matrix4, Mesh,
  MeshPhysicalNodeMaterial, NearestFilter, Object3D, PerspectiveCamera, RGFormat, RGBAFormat,
  UnsignedShortType, Vector3, BufferGeometry, BufferAttribute, type Camera, type ColorRepresentation, type Texture,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  cameraProjectionMatrix, cameraProjectionMatrixInverse, cameraWorldMatrix, Fn, ivec2, mrt, positionGeometry,
  positionWorld, screenCoordinate, screenUV, texture, uniform, vec3, vec4, velocity, wgslFn,
} from 'three/tsl';
import { BeadCore, COLORS, type Place, type Technique } from './core.ts';
import { missColor, UNMARKED } from './miss.ts';
import { BEAD_BYTES, type Layer } from './store.ts';

export { BEAD_BYTES, missColor, UNMARKED };
export type { Layer, Place, Technique };

export const BEAD_KINDS = [
  'unknown', 'outer wall', 'inner wall', 'solid fill', 'sparse fill', 'support', 'bridge', 'skirt',
  'purge', 'string', 'top surface', 'overhang wall',
] as const;

const KIND_COLORS = [
  '#9a9a9a', '#e8742a', '#e8b93a', '#8a4fd0', '#c23a3a', '#3fa45b', '#3a7fd0', '#1fa3a3',
  '#707070', '#f0f0f0', '#ff9ad5', '#1f2f9e',
];

export type ColorMode = 'tool' | 'kind' | 'temperature' | 'miss';

export interface BeadOptions {
  /** Beads to make room for at the start. It grows by itself, but knowing avoids a copy. */
  capacity?: number;
  /** Side of the shadow map, pixels. Default 4096. */
  shadowSize?: number;
  /** 0 matte to 1 rough; plastic is around 0.4. */
  roughness?: number;
  /** Size of the finished print, printer mm, if known: keeps the shadow map still as it grows. */
  expected?: { lo: [number, number, number]; hi: [number, number, number] };
  /** Vertical resolution etc. come from the renderer; nothing to set. */
  batch?: number;
}

export interface BeadHit {
  index: number;
  layer: number;
  kind: (typeof BEAD_KINDS)[number];
  tool: number;
  from: [number, number, number];
  to: [number, number, number];
  width: number;
  height: number;
  temperature: number;
}

export interface Beads {
  /** Add this to the scene. Its matrix maps printer millimeters to the scene. */
  readonly object: Object3D;
  readonly count: number;
  readonly layers: readonly Layer[];
  /** Adds whole records. `first` is the index of the first one on this plate (default: the next).
   * Beads it already has are dropped; after a gap nothing is added. Returns how many beads it has
   * now: if that's less than `first`, ask the simulator again from there. */
  append(records: ArrayBuffer | ArrayBufferView<ArrayBuffer>, first?: number): number;
  /** The bed was cleared: forgets every bead and shows new ones as they come. */
  clear(expected?: BeadOptions['expected']): void;
  /** The print came off the bed: beads from number `from` on are turned about the printer's origin
   * by `turn` radians, counterclockwise from above, then shifted by `x` and `y` mm. Cheap enough for
   * every frame. Null, or clear(), puts them back where they were laid. */
  move(from: number | null, x?: number, y?: number, turn?: number): void;
  readonly moved: Place | null;
  /** Moves with the loose print, and is where `object` is until there is one. For what belongs to
   * the print, such as its model. */
  readonly loose: Object3D;
  /** Layers to show, both ends included. Without arguments: all, following new beads. */
  setVisibleLayers(low?: number, high?: number): void;
  /** Shows only the first n beads, as the print was at that moment. Combines with the layer range.
   * Without an argument: all of them, following new beads. */
  setVisibleCount(n?: number): void;
  /** `range` is for temperature, degrees C: blue to red. Without it, the range fits the print. For
   * 'miss' it's millimeters: what still counts as right, and where the color is strongest. */
  colorBy(mode: ColorMode, range?: [number, number]): void;
  readonly colorMode: ColorMode;
  /** Copies `count` records back from `first` on, as laid: fewer if there aren't that many. */
  read(first: number, count: number): Promise<ArrayBuffer>;
  /** How far beads are from where they should be, for colorBy('miss'): two numbers a bead, near its
   * start and near its end, in thousandths of a millimeter, above 0 for too much plastic. UNMARKED:
   * not compared. Null forgets them, and so does clear(). */
  setMarks(marks: Int16Array | null, first?: number): void;
  /** Goes up when the bed is cleared. */
  readonly plate: number;
  /** What blue and red stand for when coloring by temperature, for a legend. */
  readonly temperatureRange: [number, number];
  /** Color of beads with this number: 0 to 15 are tools, 16 to 255 the stream's `mixes`. Beads that
   * touch blend into a neighbor's mix, so a color change is smooth. */
  setToolColor(tool: number, color: ColorRepresentation, translucency?: number): void;
  setLight(light: DirectionalLight, size?: number): void;
  /** For `material.receivedShadowNode` of other objects lit by the same light. */
  shadowFor(): (shadow: unknown) => unknown;
  /** The bead drawn at a pixel. Its ends are where it is now, even if the print came loose. */
  pick(x: number, y: number): Promise<BeadHit | null>;
  highlight(index: number | null): void;
  /** Drawn beads by detail level, graphics memory in bytes, and whether shadows are still catching up
   * after a jump in a huge print. Only a page that doesn't draw all the time needs that last one:
   * keep drawing until it's false. */
  stats(): { drawn: number[]; bytes: number; catchingUp: boolean };
  /** For the bench: raw control and timing. */
  readonly core: BeadCore;
  dispose(): void;
}

/** Limits the beads need above the WebGPU defaults. */
export function deviceLimits(adapter: GPUAdapter): Record<string, number> {
  const l = adapter.limits;
  return {
    maxBufferSize: l.maxBufferSize,
    maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
    maxStorageBuffersPerShaderStage: Math.min(l.maxStorageBuffersPerShaderStage, 16),
    maxColorAttachmentBytesPerSample: l.maxColorAttachmentBytesPerSample,
  };
}

export async function requestBeadDevice(adapter: GPUAdapter): Promise<GPUDevice> {
  return adapter.requestDevice({
    requiredFeatures: [...adapter.features] as GPUFeatureName[],
    requiredLimits: deviceLimits(adapter),
  });
}

class SurfaceMaterial extends MeshPhysicalNodeMaterial {
  clip: unknown = null;
  viewRay: unknown = null;

  // three.js gets a pixel's position from the triangle being drawn. Ours is a full-screen one, so
  // swap in the position of the bead that was found there, before any lighting is set up.
  override setupClipping(builder: any): any {
    const clip = this.clip;
    builder.context.clipSpace = { toVarying: () => clip };
    return (super.setupClipping as (b: any) => any).call(this, builder);
  }
  override setupPositionView(): any {
    return this.viewRay;
  }
}

function external(gpu: GPUTexture, format: any, type: any): Texture {
  const t = new ExternalTexture(gpu) as Texture;
  t.format = format;
  t.type = type;
  t.minFilter = t.magFilter = NearestFilter;
  t.generateMipmaps = false;
  t.image = { width: gpu.width, height: gpu.height };
  t.needsUpdate = true;
  return t;
}

export function createBeads(renderer: WebGPURenderer, options: BeadOptions = {}): Beads {
  const device = (renderer as any).backend.device as GPUDevice;
  if (!device) throw new Error('createBeads needs `await renderer.init()` first');
  const core = new BeadCore(device, options);
  if (options.roughness !== undefined) core.look.roughness = options.roughness;
  if (options.expected) core.given = options.expected;
  core.look.kinds = Array.from({ length: 16 }, (_, i) => {
    const c = new Color(KIND_COLORS[i] ?? '#808080');
    return [c.r, c.g, c.b];
  });

  // --- what three.js sees -------------------------------------------------------------------
  core.resize(16, 16);
  const nodes = {
    normals: texture(external(core.normals, RGBAFormat, HalfFloatType)),
    colors: texture(external(core.colors, RGBAFormat, undefined)),
    depths: texture(external(core.depths, RGFormat, FloatType)),
  };
  let outputs = core.outputs;
  const at = ivec2(screenCoordinate.xy as any);
  const load = (n: any) => n.load(at);
  const dz = load(nodes.depths).toVar();
  const nm = load(nodes.normals).toVar();
  const col = load(nodes.colors).toVar();

  const material = new SurfaceMaterial();
  material.name = 'beads';
  // View-space position of the pixel, from its distance.
  const ndc = vec4(screenUV.x.mul(2).sub(1), screenUV.y.mul(-2).add(1), 0.5, 1) as any;
  const far = (cameraProjectionMatrixInverse as any).mul(ndc).toVar();
  const dir = far.xyz.div(far.w).toVar();
  const viewPos = dir.mul(dz.r.div(dir.z)).toVar();
  const clip = (cameraProjectionMatrix as any).mul(vec4(viewPos, 1)).toVar();
  material.vertexNode = vec4((positionGeometry as any).xy, 0.5, 1) as any;
  const corner = (cameraProjectionMatrixInverse as any).mul(vec4((positionGeometry as any).xy, 0.5, 1));
  material.viewRay = corner.xyz.div(corner.w);
  material.clip = clip;
  material.maskNode = dz.r.lessThan(0) as any;
  material.depthNode = clip.z.div(clip.w) as any;
  material.normalNode = Fn(() => {
    const n = vec3(nm.x, nm.y, nm.x.abs().add(nm.y.abs()).oneMinus()).toVar() as any;
    const t = n.z.negate().max(0).toVar();
    n.x.addAssign(n.x.greaterThanEqual(0).select(t.negate(), t));
    n.y.addAssign(n.y.greaterThanEqual(0).select(t.negate(), t));
    return n.normalize();
  })() as any;
  material.colorNode = vec4(col.rgb.mul(col.rgb), 1) as any;
  material.roughnessNode = col.a as any;
  material.metalness = 0;
  material.ior = 1.53;
  material.aoNode = nm.z as any;
  material.receivedShadowPositionNode = (cameraWorldMatrix as any).mul(vec4(viewPos, 1)).xyz as any;
  const beadShadow = nm.w;
  material.receivedShadowNode = ((shadow: any) => shadow.mul(beadShadow)) as any;
  const glow = uniform(new Color(0, 0, 0)) as any;
  // A little even light when colors are measurements, so they can be read in the shade too.
  const even = uniform(0) as any;
  const isLoose = dz.g.lessThan(-0.5);
  const through = isLoose.select(dz.g.negate().sub(1), dz.g);
  material.emissiveNode = col.rgb.mul(col.rgb).mul(through.mul(glow).add(even)) as any;

  // Motion of each pixel since the last frame, for temporal anti-aliasing.
  const toClip = uniform(new Matrix4()) as any;
  const toClipBefore = uniform(new Matrix4()) as any;
  const world = (cameraWorldMatrix as any).mul(vec4(viewPos, 1));
  const now = toClip.mul(world);
  /** From where a point of the loose print is to where it was, in the scene. */
  const back = uniform(new Matrix4()) as any;
  const before = toClipBefore.mul(isLoose.select(back.mul(world), world));
  material.mrtNode = mrt({ velocity: now.xy.div(now.w).sub(before.xy.div(before.w)) } as any) as any;

  const geometry = new BufferGeometry();
  geometry.setAttribute('position',
    new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const mesh = new Mesh(geometry, material);
  mesh.name = 'beads';
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = true;

  const loose = new Object3D();
  loose.name = 'loose print';
  loose.matrixAutoUpdate = false;
  mesh.add(loose);
  const placedBefore = new Matrix4();

  let light: DirectionalLight | null = null;
  let low = 0;
  let high = Infinity;
  let limit = Infinity;
  /** Turns the layer range and the replay position into a range of beads. */
  const applyRange = () => {
    const { layers, count } = core.store;
    core.first = low <= 0 ? 0 : (layers[Math.min(low, layers.length)]?.first ?? count);
    core.end = Math.max(core.first, Math.min(layers[high + 1]?.first ?? count, limit, count));
  };
  const size = { width: 0, height: 0 };
  const vp = new Matrix4();
  const mv = new Matrix4();
  const inverse = new Matrix4();
  const v = new Vector3();
  const w = new Vector3();
  const mapMatrix = uniform(new Matrix4()) as any;
  const mapMm = uniform(new Vector3(1, 1, 0)) as any; // width, depth (mm), 1 if there's a map
  const lightTan = uniform(0.035) as any;

  mesh.onBeforeRender = (r: any, _scene: any, camera: Camera) => {
    const target = r.getRenderTarget();
    if (target) {
      size.width = target.width;
      size.height = target.height;
    } else {
      size.width = r.domElement.width;
      size.height = r.domElement.height;
    }
    core.resize(size.width, size.height);
    applyRange();
    core.look.tempRange = tempRange();
    even.value = core.look.colorBy === 'miss' ? 0.2 : 0;

    inverse.copy(mesh.matrixWorld).invert();
    if (light) {
      light.getWorldPosition(v);
      light.target.getWorldPosition(w);
      v.sub(w).transformDirection(inverse);
      const l = core.look.toLight;
      if (Math.abs(l[0] - v.x) + Math.abs(l[1] - v.y) + Math.abs(l[2] - v.z) > 1e-5) {
        core.look.toLight = [v.x, v.y, v.z];
        core.shadow.dirty = true; // the sky map looks straight down, whatever the light does
      }
      glow.value.copy(light.color).multiplyScalar(light.intensity * 0.32);
    }

    mv.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
    vp.multiplyMatrices(camera.projectionMatrix, mv);
    core.render({
      viewProjection: vp.elements,
      modelView: mv.elements,
      focal: camera.projectionMatrix.elements[5],
      near: (camera as PerspectiveCamera).near,
    });

    if (outputs !== core.outputs) {
      outputs = core.outputs;
      (nodes.normals as any).value = external(core.normals, RGBAFormat, HalfFloatType);
      (nodes.colors as any).value = external(core.colors, RGBAFormat, undefined);
      (nodes.depths as any).value = external(core.depths, RGFormat, FloatType);
    }

    toClipBefore.value.copy(toClip.value);
    const steady = ((velocity as any).projectionMatrix as Matrix4 | null) ?? camera.projectionMatrix;
    toClip.value.multiplyMatrices(steady, camera.matrixWorldInverse);
    if (placedBefore.equals(loose.matrix)) back.value.identity();
    else {
      back.value.copy(loose.matrix).invert().premultiply(placedBefore).premultiply(mesh.matrixWorld).multiply(inverse);
      placedBefore.copy(loose.matrix);
    }

    const lookup = new Matrix4().fromArray(core.shadow.lookup());
    mapMatrix.value.multiplyMatrices(lookup, inverse);
    mapMm.value.set(core.shadow.mm[0], core.shadow.mm[2], core.shadow.fitted ? 1 : 0);
    lightTan.value = core.look.lightSize;
  };

  const shadowTexture = new DepthTexture(core.shadow.size, core.shadow.size, UnsignedShortType);
  (shadowTexture as any).isExternalTexture = true;
  (shadowTexture as any).sourceTexture = core.shadow.texture;
  shadowTexture.minFilter = shadowTexture.magFilter = NearestFilter;
  // three.js guesses how many samples a depth texture has from the renderer until it knows the
  // texture. With anti-aliasing on it would guess wrong, so introduce them now.
  renderer.initTexture(shadowTexture);
  const softShadow = wgslFn(/* wgsl */ `
    fn beadSoftShadow(map: texture_depth_2d, c: vec3f, mm: vec3f, size: f32, px: vec2f) -> f32 {
      if (mm.z < 0.5 || any(c.xy <= vec2f(0)) || any(c.xy >= vec2f(1))) { return 1.0; }
      let res = vec2f(textureDimensions(map));
      let texel = mm.x / res.x;
      let spin = 6.2831853 * fract(52.9829189 * fract(dot(px, vec2f(0.06711056, 0.00583715))));
      var n = 0.0;
      var sum = 0.0;
      for (var i = 0; i < 12; i++) {
        let r = sqrt((f32(i) + 0.5) / 12.0) * 6.0;
        let a = f32(i) * 2.3999632 + spin;
        let z = textureLoad(map, vec2i((c.xy + r * vec2f(cos(a), sin(a)) / mm.x) * res), 0);
        let d = (z - c.z) * mm.y;
        if (z > 0.0 && d > 0.05) { n += 1.0; sum += d; }
      }
      if (n == 0.0) { return 1.0; }
      let soft = clamp(sum / n * size, texel, 10.0);
      var hit = 0.0;
      for (var i = 0; i < 20; i++) {
        let r = sqrt((f32(i) + 0.5) / 20.0) * soft;
        let a = f32(i) * 2.3999632 + spin;
        let z = textureLoad(map, vec2i((c.xy + r * vec2f(cos(a), sin(a)) / mm.x) * res), 0);
        let d = (z - c.z) * mm.y;
        if (z > 0.0 && d > 0.05) { hit += 1.0; }
      }
      return 1.0 - hit / 20.0;
    }
  `);

  let fixedRange: [number, number] | null = null;
  /** Whole fives around the print's temperatures and at least 20 degrees, so colors hold still. */
  const tempRange = (): [number, number] => {
    if (fixedRange) return fixedRange;
    const { coldest, hottest } = core.store;
    if (coldest > hottest) return [180, 280];
    const low = Math.floor(coldest / 5) * 5;
    const high = Math.ceil(hottest / 5) * 5;
    const more = Math.max(Math.ceil((20 - (high - low)) / 10) * 5, 0);
    return [low - more, high + more];
  };

  const setLoose = () => {
    const p = core.place;
    loose.matrix.makeRotationZ(p?.turn ?? 0).setPosition(p?.x ?? 0, p?.y ?? 0, 0);
    loose.matrixWorldNeedsUpdate = true;
  };

  const f32 = new Float32Array(8);
  const beads: Beads = {
    object: mesh,
    core,
    get count() {
      return core.store.count;
    },
    get layers() {
      return core.store.layers;
    },
    append(records, first = core.store.count) {
      const have = core.store.count;
      const n = records.byteLength / BEAD_BYTES;
      if (first > have || first + n <= have) return have;
      const skip = (have - first) * BEAD_BYTES;
      const from = ArrayBuffer.isView(records) ? records.byteOffset : 0;
      const buffer = ArrayBuffer.isView(records) ? records.buffer : records;
      core.store.append(new Uint8Array(buffer, from + skip, records.byteLength - skip));
      return core.store.count;
    },
    loose,
    move(from, x = 0, y = 0, turn = 0) {
      core.place = from === null ? null : { from, x, y, turn };
      setLoose();
    },
    get moved() {
      return core.place;
    },
    clear(expected) {
      core.store.clear();
      core.given = expected ?? null;
      low = 0;
      high = limit = Infinity;
      applyRange();
      core.clearView();
      setLoose();
    },
    setVisibleLayers(from = 0, to = Infinity) {
      low = from;
      high = to;
      applyRange();
    },
    setVisibleCount(n = Infinity) {
      limit = Math.max(0, Math.floor(n));
      applyRange();
    },
    colorBy(mode, range) {
      core.look.colorBy = mode;
      if (mode === 'miss') {
        core.look.missRange = range ?? [0.1, 0.5];
        return;
      }
      fixedRange = range ?? null;
      core.look.tempRange = tempRange();
    },
    get colorMode() {
      return core.look.colorBy;
    },
    read: (first, count) => core.read(first, count),
    setMarks(marks, first) {
      core.store.setMarks(marks, first);
    },
    get plate() {
      return core.store.plate;
    },
    get temperatureRange() {
      return tempRange();
    },
    setToolColor(tool, color, translucency = 0.35) {
      if (!(tool >= 0 && tool < COLORS)) return;
      const c = new Color(color);
      core.look.tools[tool] = [c.r, c.g, c.b, translucency];
    },
    setLight(l, lightSize = 0.035) {
      light = l;
      core.look.lightSize = lightSize;
      core.refreshMaps();
    },
    shadowFor() {
      const c = mapMatrix.mul(vec4(positionWorld as any, 1)).xyz;
      const s = (softShadow as any)({
        map: texture(shadowTexture as any), c, mm: mapMm, size: lightTan, px: screenCoordinate.xy,
      });
      return (shadow: any) => shadow.mul(s);
    },
    async pick(x, y) {
      const hit = await core.pick(x, y);
      if (!hit) return null;
      f32.set(new Float32Array(hit.record));
      const u16 = new Uint16Array(hit.record);
      const u8 = new Uint8Array(hit.record);
      const now = (o: number): [number, number, number] => {
        const p = core.place;
        if (!p || hit.index < p.from) return [f32[o], f32[o + 1], f32[o + 2]];
        const c = Math.cos(p.turn);
        const s = Math.sin(p.turn);
        return [c * f32[o] - s * f32[o + 1] + p.x, s * f32[o] + c * f32[o + 1] + p.y, f32[o + 2]];
      };
      const l = core.store.layers;
      let a = 0;
      let b = l.length - 1;
      while (a < b) {
        const m = (a + b + 1) >> 1;
        if (l[m].first <= hit.index) a = m;
        else b = m - 1;
      }
      return {
        index: hit.index,
        layer: a,
        kind: BEAD_KINDS[u8[31]] ?? 'unknown',
        tool: u8[30],
        from: now(0),
        to: now(3),
        width: u16[12] / 1000,
        height: u16[13] / 1000,
        temperature: u16[14] / 10,
      };
    },
    highlight(index) {
      core.look.picked = index ?? -1;
    },
    stats: () => ({ drawn: core.drawn, bytes: core.bytes, catchingUp: core.catchingUp }),
    dispose() {
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
      core.dispose();
    },
  };
  return beads;
}
