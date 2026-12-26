// The bead renderer without three.js: finds which bead covers each pixel, then works out that
// pixel's surface. See index.ts for the public interface and why it's built this way.

import { BeadStore, CLUSTER } from './store.ts';
import { ARGS, CULL, HIZ, RASTER, SURFACE } from './wgsl.ts';

export type Mat4 = ArrayLike<number>; // column-major, as in three.js

export interface CameraView {
  /** Bead space (mm) to clip space, with ordinary three.js WebGPU depth or any other. Only its x,
   * y and w rows are used. */
  viewProjection: Mat4;
  /** Bead space to view space; its scale is the size of a millimeter in the scene. */
  modelView: Mat4;
  /** projection[5]: 1 / tan(half the vertical field of view). */
  focal: number;
  near: number;
}

export type Technique =
  | 'culled' // hidden beads skipped, detail by size on screen (the one to use)
  | 'boxes' // every bead as a 6-triangle box (comparison)
  | 'tubes'; // every bead as an 8-sided tube with round ends (comparison: the usual approach)

export interface CoreOptions {
  capacity?: number;
  shadowSize?: number;
  skySize?: number;
  /** Beads per draw instance. */
  batch?: number;
}

interface Shape {
  entry: 'box' | 'tube';
  verts: number;
  profile: number;
  cap: number;
  indices: Uint16Array<ArrayBuffer>;
}

const BINS = 4;
const VIEW_BYTES = 304;
/** Numbers a bead's `tool` can have: 16 tools, then mixed colors. */
export const COLORS = 256;
const LOOK_BYTES = 464 + COLORS * 16;
const DEPTH = 'depth32float' as const;
/** Shadow and sky maps: a 600 mm deep view in 65,535 steps is 0.01 mm a step. */
const MAP_DEPTH = 'depth16unorm' as const;
const MAP_PIXEL = 2;

function tubeIndices(profile: number, cap: number): number[] {
  const out: number[] = [];
  const rings = 2 * (cap + 1);
  for (let r = 0; r + 1 < rings; r++) {
    for (let k = 0; k < profile; k++) {
      const a = r * profile + k;
      const b = r * profile + ((k + 1) % profile);
      out.push(a, a + profile, b, b, a + profile, b + profile);
    }
  }
  return out;
}

function shape(entry: 'box' | 'tube', profile: number, cap: number, batch: number): Shape {
  const verts = entry === 'box' ? 7 : profile * 2 * (cap + 1);
  const one =
    entry === 'box'
      ? [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5, 0, 5, 6, 0, 6, 1]
      : tubeIndices(profile, cap);
  const indices = new Uint16Array(one.length * batch);
  for (let b = 0; b < batch; b++) {
    for (let i = 0; i < one.length; i++) indices[b * one.length + i] = one[i] + b * verts;
  }
  return { entry, verts, profile, cap, indices };
}

/** A print that came off the bed: its first bead, and where it is now. Its beads were laid somewhere
 * else on the bed: turn them about the printer's origin, counterclockwise from above, then shift. */
export interface Place { readonly from: number; readonly x: number; readonly y: number; readonly turn: number }

/** The last fields of `View` in wgsl.ts. */
function placeData(p: Place | null): ArrayBuffer {
  const data = new ArrayBuffer(32);
  new Float32Array(data).set(p ? [Math.cos(p.turn), Math.sin(p.turn), p.x, p.y] : [1, 0, 0, 0]);
  new Uint32Array(data)[4] = p ? p.from : 0xffffffff;
  return data;
}
const PLACE_AT = 272;

/** A copy of a map as it was with the beads up to `end`. */
interface Saved { texture: GPUTexture; end: number }

/** A square, flat-projected depth map of the beads, seen along one direction.
 *
 * Adding beads is cheap: they're drawn on top. Taking them away isn't possible, so going back means
 * starting from an earlier copy. Copies are kept at whole steps of beads: every step close to where
 * the print is now, and a few far apart over the rest of it, for a jump. */
class DepthMap {
  static readonly SAVES = 8;
  static readonly NEAR = 4;
  static readonly FAR = 4;
  saved: Saved[] = [];
  /** First bead in the copies. */
  savedFrom = 0;
  /** A range being worked toward over several frames. */
  goal: { first: number; end: number } | null = null;
  private spare: GPUTexture[] = [];
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly uniform: GPUBuffer;
  readonly matrix = new Float32Array(16);
  readonly mm = new Float32Array(4);
  dir = [0, 0, 1];
  dirty = true;
  drawnTo = 0;
  drawnFrom = 0;
  /** Where the loose print was when this was drawn. */
  place: Place | null = null;
  fitted = false;
  generation = -1;
  bind: GPUBindGroup | null = null;
  private readonly device: GPUDevice;
  private readonly label: string;
  readonly size: number;

  constructor(device: GPUDevice, size: number, label: string) {
    this.device = device;
    this.size = size;
    this.label = label;
    this.texture = this.make();
    this.view = this.texture.createView();
    this.uniform = device.createBuffer({
      label: `beads ${label} view`,
      size: VIEW_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private make(): GPUTexture {
    const U = GPUTextureUsage;
    return this.device.createTexture({
      label: `beads ${this.label}`, size: [this.size, this.size], format: MAP_DEPTH,
      usage: U.RENDER_ATTACHMENT | U.TEXTURE_BINDING | U.COPY_SRC | U.COPY_DST,
    });
  }

  get bytes(): number {
    return this.size ** 2 * MAP_PIXEL * (1 + this.saved.length + this.spare.length);
  }

  copy(e: GPUCommandEncoder, from: GPUTexture, to: GPUTexture): void {
    e.copyTextureToTexture({ texture: from }, { texture: to }, [this.size, this.size]);
  }

  /** The latest copy with no bead past `end`. */
  before(end: number): Saved | null {
    let best: Saved | null = null;
    for (const s of this.saved) if (s.end <= end && (!best || s.end > best.end)) best = s;
    return best;
  }

  /** How many steps apart the copies for jumps are, for a print this many steps long. */
  private static apart(steps: number): number {
    return 2 ** Math.max(Math.ceil(Math.log2(Math.max(steps, 1) / DepthMap.FAR)), 0);
  }

  /** Whether to keep a copy at step `k` when the print is at step `now` of `steps`. */
  static keeps(k: number, now: number, steps: number): boolean {
    return k % DepthMap.apart(steps) === 0 || (k <= now && now - k < DepthMap.NEAR);
  }

  /** A texture to save beads up to `end` in. Gives up the copy that's least use. */
  save(end: number, step: number, now: number, steps: number): GPUTexture {
    const same = this.saved.find((s) => s.end === end);
    if (same) return same.texture;
    if (this.saved.length >= DepthMap.SAVES) {
      const apart = DepthMap.apart(steps);
      const worth = (s: Saved) => {
        const k = (s.end - this.savedFrom) / step;
        return (k % apart === 0 ? 1e6 : 0) - Math.abs(k - now);
      };
      const worst = this.saved.reduce((a, b) => (worth(b) < worth(a) ? b : a));
      this.saved.splice(this.saved.indexOf(worst), 1);
      this.spare.push(worst.texture);
    }
    const texture = this.spare.pop() ?? this.make();
    this.saved.push({ texture, end });
    return texture;
  }

  /** The copies no longer match the beads, the light or the first bead. */
  forget(first: number): void {
    for (const s of this.saved) this.spare.push(s.texture);
    this.saved = [];
    this.savedFrom = first;
    this.goal = null;
  }

  /** Gives the copies' memory back. Not while a frame is being put together. */
  free(): void {
    this.forget(0);
    for (const t of this.spare) t.destroy();
    this.spare = [];
  }

  /** Fits the map around a box, with room to grow. */
  fit(lo: number[], hi: number[]): void {
    const l = this.dir;
    const n = Math.hypot(l[0], l[1], l[2]);
    const z = [l[0] / n, l[1] / n, l[2] / n];
    const t = Math.abs(z[2]) > 0.95 ? [0, 1, 0] : [0, 0, 1];
    let x = [t[1] * z[2] - t[2] * z[1], t[2] * z[0] - t[0] * z[2], t[0] * z[1] - t[1] * z[0]];
    const xn = Math.hypot(x[0], x[1], x[2]);
    x = x.map((v) => v / xn);
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const axes = [x, y, z];
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let c = 0; c < 8; c++) {
      const p = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
      for (let a = 0; a < 3; a++) {
        const d = axes[a][0] * p[0] + axes[a][1] * p[1] + axes[a][2] * p[2];
        min[a] = Math.min(min[a], d);
        max[a] = Math.max(max[a], d);
      }
    }
    for (let a = 0; a < 3; a++) {
      min[a] -= 1;
      max[a] += 1;
    }
    // Square, so one texel is the same size both ways.
    const span = Math.max(max[0] - min[0], max[1] - min[1]);
    for (let a = 0; a < 2; a++) {
      const mid = (min[a] + max[a]) / 2;
      min[a] = mid - span / 2;
      max[a] = mid + span / 2;
    }
    const depth = max[2] - min[2];
    const m = this.matrix;
    // Clip space for drawing the map.
    const s = 2 / span;
    for (let k = 0; k < 3; k++) {
      m[k * 4] = x[k] * s;
      m[k * 4 + 1] = y[k] * s;
      m[k * 4 + 2] = z[k] / depth;
      m[k * 4 + 3] = 0;
    }
    m[12] = -((min[0] + max[0]) / 2) * s;
    m[13] = -((min[1] + max[1]) / 2) * s;
    m[14] = -min[2] / depth;
    m[15] = 1;
    this.mm.set([span, span, depth, 1]);
    const data = new ArrayBuffer(VIEW_BYTES);
    const f = new Float32Array(data);
    f.set(m, 0);
    f.set([z[0], z[1], z[2], 0], 44);
    f.set([this.size, this.size, this.size / span, 0], 48);
    this.device.queue.writeBuffer(this.uniform, 0, data);
    this.fitted = true;
  }

  /** Clip-space matrix to texture coordinates. */
  lookup(): Float32Array {
    const m = this.matrix;
    const o = new Float32Array(16);
    for (let k = 0; k < 4; k++) {
      o[k * 4] = m[k * 4] * 0.5 + (k === 3 ? 0.5 : 0);
      o[k * 4 + 1] = m[k * 4 + 1] * -0.5 + (k === 3 ? 0.5 : 0);
      o[k * 4 + 2] = m[k * 4 + 2];
      o[k * 4 + 3] = m[k * 4 + 3];
    }
    return o;
  }

  dispose(): void {
    this.free();
    this.texture.destroy();
    this.uniform.destroy();
  }
}

export interface Look {
  /** Direction toward the main light, bead space. */
  toLight: [number, number, number];
  /** Half the angle the light covers, as a tangent: 0.01 hard, 0.1 very soft. */
  lightSize: number;
  shadows: boolean;
  /** Linear RGB colors by the bead's tool number, 0 to 255; the fourth number is how much light passes through. */
  tools: [number, number, number, number][];
  kinds: [number, number, number][];
  colorBy: 'tool' | 'kind' | 'temperature' | 'miss';
  tempRange: [number, number];
  /** Misses up to the first are right, from the second on have the strongest color, mm. */
  missRange: [number, number];
  roughness: number;
  grain: number;
  unevenness: number;
  picked: number;
}

export class BeadCore {
  readonly store: BeadStore;
  technique: Technique = 'culled';
  /** Bead height on screen, in pixels, above which it's a detailed tube, or any tube at all. */
  nearPx = 26;
  midPx = 2.5;    // by then layer lines have blended, so the switch can't be seen
  /** Range of beads drawn. */
  first = 0;
  end = 0;
  look: Look;
  private loose: Place | null = null;

  width = 0;
  height = 0;
  normals!: GPUTexture;
  colors!: GPUTexture;
  depths!: GPUTexture;
  /** Goes up when the output textures are replaced. */
  outputs = 0;

  /** Query slots: write pass times here if set. */
  timing: ((label: string) => GPUComputePassTimestampWrites | undefined) | null = null;

  private readonly device: GPUDevice;
  private readonly batch: number;
  private readonly shapes: Shape[];
  private readonly indexBuffers: GPUBuffer[];
  private readonly caps: number[] = [0, 0, 0, 0];
  private readonly bases: number[] = [0, 0, 0, 0];
  private listSize = 0;

  private readonly viewBuffer: GPUBuffer;
  private readonly lookBuffer: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly args: GPUBuffer;
  private readonly nextArgs: [GPUBuffer, GPUBuffer];
  private lists: GPUBuffer[] = []; // [a, b, fresh]
  private work!: GPUBuffer;

  private readonly g0: GPUBindGroupLayout;
  private readonly g1List: GPUBindGroupLayout;
  private readonly g1Cull: GPUBindGroupLayout;
  private readonly g1Args: GPUBindGroupLayout;
  private readonly g1Surface: GPUBindGroupLayout;
  private readonly hizLayout: GPUBindGroupLayout;

  private readonly pCullClusters: GPUComputePipeline;
  private readonly pCullBeads: GPUComputePipeline;
  private readonly pDispatch: GPUComputePipeline;
  private readonly pDraw: GPUComputePipeline;
  private readonly pHizFirst: GPUComputePipeline;
  private readonly pHizDown: GPUComputePipeline;
  private readonly pSurface: GPUComputePipeline;
  private readonly pBins: GPURenderPipeline[];
  private readonly pAll: GPURenderPipeline[];
  private readonly pMap: GPURenderPipeline;

  private ids!: GPUTexture;
  private depth!: GPUTexture;
  private hiz!: GPUTexture;
  private hizMips = 1;
  private hizW = 1;
  private hizH = 1;
  private hizBinds: GPUBindGroup[] = [];
  private bView!: GPUBindGroup;
  private bLists: GPUBindGroup[] = [];
  private bCull: GPUBindGroup[] = [];
  private bArgs: GPUBindGroup[] = [];
  private bSurface!: GPUBindGroup;
  private boundGeneration = -1;
  private boundOutputs = -1;

  readonly shadow: DepthMap;
  readonly sky: DepthMap;
  private frame = 1;
  private flip = 0;
  private readonly viewData = new ArrayBuffer(VIEW_BYTES);
  private readonly pickBuffer: GPUBuffer;
  private picking = false;
  private readonly statBuffer: GPUBuffer;
  private readingStats = false;
  /** Beads drawn in the last measured frame, by detail level: box, tube, capped tube, close-up. */
  drawn = [0, 0, 0, 0];
  /** Groups of 16 beads that needed a bead-by-bead look. */
  testedGroups = 0;
  /** Set when the shadow or sky map had to go back, or catch up a long way, in the last frame. */
  redrewMaps = false;
  /** Most beads drawn into a map at once to go back or catch up: about a millisecond's worth on an
   * RTX 4070. It's also how far apart copies are. A multiple of the batch size. */
  mapStep = 1 << 20;

  constructor(device: GPUDevice, options: CoreOptions = {}) {
    this.device = device;
    this.batch = options.batch ?? 128;
    this.store = new BeadStore(device, options.capacity ?? 200_000);
    this.shadow = new DepthMap(device, options.shadowSize ?? 4096, 'shadow map');
    this.sky = new DepthMap(device, options.skySize ?? 2048, 'sky map');
    this.look = {
      toLight: [0.4, -0.6, 0.9],
      lightSize: 0.035,
      shadows: true,
      tools: Array.from({ length: COLORS }, () => [0.5, 0.5, 0.5, 0.3]),
      kinds: Array.from({ length: 16 }, () => [0.5, 0.5, 0.5]),
      colorBy: 'tool',
      tempRange: [180, 280],
      missRange: [0.1, 0.5],
      roughness: 0.4,
      grain: 0.07,
      unevenness: 0.05,
      picked: -1,
    };

    const B = GPUBufferUsage;
    const buf = (label: string, size: number, usage: number) =>
      device.createBuffer({ label: `beads ${label}`, size, usage });
    this.viewBuffer = buf('view', VIEW_BYTES, B.UNIFORM | B.COPY_DST);
    this.lookBuffer = buf('look', LOOK_BYTES, B.UNIFORM | B.COPY_DST);
    this.counters = buf('counters', 48, B.STORAGE | B.COPY_DST | B.COPY_SRC);
    const argUse = B.STORAGE | B.INDIRECT | B.COPY_DST;
    this.args = buf('args', 96, argUse);
    this.nextArgs = [buf('args a', 96, argUse), buf('args b', 96, argUse)];
    this.pickBuffer = buf('pick', 256 + 32, B.COPY_DST | B.MAP_READ);
    this.statBuffer = buf('stats', 48, B.COPY_DST | B.MAP_READ);

    this.shapes = [
      shape('box', 0, 0, this.batch),
      shape('tube', 8, 0, this.batch),
      shape('tube', 8, 2, this.batch),
      shape('tube', 20, 5, this.batch),
    ];
    this.indexBuffers = this.shapes.map((s, i) => {
      const b = buf(`indices ${i}`, Math.ceil(s.indices.byteLength / 4) * 4, B.INDEX | B.COPY_DST);
      device.queue.writeBuffer(b, 0, s.indices.buffer);
      return b;
    });

    const S = GPUShaderStage;
    const ro = { type: 'read-only-storage' } as const;
    const rw = { type: 'storage' } as const;
    const layout = (label: string, entries: GPUBindGroupLayoutEntry[]) =>
      device.createBindGroupLayout({ label: `beads ${label}`, entries });
    const all = S.VERTEX | S.FRAGMENT | S.COMPUTE;
    this.g0 = layout('view', [
      { binding: 0, visibility: all, buffer: { type: 'uniform' } },
      { binding: 1, visibility: all, buffer: ro },
    ]);
    this.g1List = layout('list', [{ binding: 0, visibility: S.VERTEX, buffer: ro }]);
    this.g1Cull = layout('cull', [
      { binding: 0, visibility: S.COMPUTE, buffer: ro },
      { binding: 1, visibility: S.COMPUTE, buffer: rw },
      { binding: 2, visibility: S.COMPUTE, buffer: rw },
      { binding: 3, visibility: S.COMPUTE, buffer: rw },
      { binding: 4, visibility: S.COMPUTE, buffer: rw },
      { binding: 5, visibility: S.COMPUTE, buffer: rw },
      { binding: 6, visibility: S.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    ]);
    this.g1Args = layout('args', [0, 1, 2, 3, 4].map((binding) => ({
      binding, visibility: S.COMPUTE, buffer: rw,
    })));
    const store = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry => ({
      binding, visibility: S.COMPUTE, storageTexture: { access: 'write-only', format },
    });
    this.g1Surface = layout('surface', [
      { binding: 0, visibility: S.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: S.COMPUTE, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: S.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: S.COMPUTE, texture: { sampleType: 'depth' } },
      store(4, 'rgba16float'),
      store(5, 'rgba8unorm'),
      store(6, 'rg32float'),
      { binding: 7, visibility: S.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 8, visibility: S.COMPUTE, buffer: { type: 'read-only-storage' } },
    ]);
    this.hizLayout = layout('hiz', [
      { binding: 0, visibility: S.COMPUTE, texture: { sampleType: 'depth' } },
      store(1, 'r32float'),
      { binding: 2, visibility: S.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    ]);

    const pl = (...bindGroupLayouts: GPUBindGroupLayout[]) =>
      device.createPipelineLayout({ bindGroupLayouts });
    const mod = (label: string, code: string) =>
      device.createShaderModule({ label: `beads ${label}`, code });
    const compute = (
      module: GPUShaderModule, entryPoint: string, l: GPUPipelineLayout,
      constants?: Record<string, number>,
    ) => device.createComputePipeline({
      label: `beads ${entryPoint}`, layout: l, compute: { module, entryPoint, constants },
    });
    const cull = mod('cull', CULL);
    this.pCullClusters = compute(cull, 'cullClusters', pl(this.g0, this.g1Cull));
    this.pCullBeads = compute(cull, 'cullBeads', pl(this.g0, this.g1Cull));
    const args = mod('args', ARGS);
    const counts: Record<string, number> = { BATCH: this.batch };
    this.shapes.forEach((s, i) => (counts[`I${i}`] = s.indices.length / this.batch));
    this.pDispatch = compute(args, 'dispatchArgs', pl(this.g0, this.g1Args));
    this.pDraw = compute(args, 'drawArgs', pl(this.g0, this.g1Args), counts);
    const hiz = mod('hiz', HIZ);
    this.pHizFirst = compute(hiz, 'first', pl(this.hizLayout));
    this.pHizDown = compute(hiz, 'down', pl(this.hizLayout));
    this.pSurface = compute(mod('surface', SURFACE), 'main', pl(this.g0, this.g1Surface));

    const raster = mod('raster', RASTER);
    const rl = pl(this.g0, this.g1List);
    const draw = (bin: number, everything: boolean, colorless: boolean) => {
      const s = this.shapes[bin];
      return device.createRenderPipeline({
        label: `beads ${s.entry} ${bin}`,
        layout: rl,
        vertex: {
          module: raster,
          entryPoint: s.entry,
          constants: {
            BATCH: this.batch, VERTS: s.verts, BIN: bin, ALL: everything ? 1 : 0,
            ...(s.entry === 'tube' ? { PROFILE: s.profile, CAP: s.cap } : {}),
          },
        },
        fragment: colorless
          ? undefined
          : { module: raster, entryPoint: 'ident', targets: [{ format: 'r32uint' }] },
        primitive: { topology: 'triangle-list', cullMode: s.entry === 'box' ? 'none' : 'back' },
        depthStencil: { format: colorless ? MAP_DEPTH : DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
      });
    };
    this.pBins = this.shapes.map((_, i) => draw(i, false, false));
    this.pAll = this.shapes.map((_, i) => draw(i, true, false));
    this.pMap = draw(0, true, true);
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    for (const t of [this.ids, this.depth, this.hiz, this.normals, this.colors, this.depths]) {
      t?.destroy();
    }
    const T = GPUTextureUsage;
    const tex = (label: string, format: GPUTextureFormat, usage: number, size = [width, height], mipLevelCount = 1) =>
      this.device.createTexture({ label: `beads ${label}`, size, format, usage, mipLevelCount });
    this.ids = tex('ids', 'r32uint', T.RENDER_ATTACHMENT | T.TEXTURE_BINDING | T.COPY_SRC);
    this.depth = tex('depth', DEPTH, T.RENDER_ATTACHMENT | T.TEXTURE_BINDING);
    const out = T.STORAGE_BINDING | T.TEXTURE_BINDING;
    this.normals = tex('normals', 'rgba16float', out);
    this.colors = tex('colors', 'rgba8unorm', out);
    this.depths = tex('depths', 'rg32float', out);
    this.hizW = 2 ** Math.floor(Math.log2(width));
    this.hizH = 2 ** Math.floor(Math.log2(height));
    this.hizMips = Math.floor(Math.log2(Math.max(this.hizW, this.hizH))) + 1;
    this.hiz = tex('hiz', 'r32float', out, [this.hizW, this.hizH], this.hizMips);
    this.outputs++;
  }

  /** Graphics memory in bytes, as asked for. */
  get bytes(): number {
    const px = this.width * this.height;
    const maps = this.shadow.bytes + this.sky.bytes;
    return (
      this.store.bytes + this.listSize * 4 * 3 + this.work.size + maps +
      px * (4 + 4 + 8 + 4 + 8) + this.hizW * this.hizH * 4 * 1.334
    );
  }

  get place(): Place | null {
    return this.loose;
  }
  /** The same place is the same object, so maps can tell whether they still show it. */
  set place(p: Place | null) {
    const q = this.loose;
    if (p && q && p.from === q.from && p.x === q.x && p.y === q.y && p.turn === q.turn) return;
    this.loose = p && { ...p };
  }

  /** After the bed is cleared. */
  clearView(): void {
    this.loose = null;
    this.fittedBox = null;
    this.expected = this.given;
    this.shadow.free();
    this.sky.free();
    this.refreshMaps();
  }

  /** Redraw the shadow maps from the start: the range, the light or the beads' box changed. */
  refreshMaps(): void {
    this.shadow.dirty = true;
    this.sky.dirty = true;
  }

  private bind(): void {
    const d = this.device;
    const s = this.store;
    if (this.boundGeneration !== s.generation) {
      const cap = s.capacity;
      const round = (n: number) => Math.ceil(n / this.batch) * this.batch;
      const caps = [
        round(Math.min(cap, 4 << 20)), round(Math.min(cap, 1 << 20)),
        round(Math.min(cap, 1 << 19)), round(Math.min(cap, 1 << 17)),
      ];
      const size = caps.reduce((a, b) => a + b, 0);
      if (size !== this.listSize) {
        this.listSize = size;
        for (const b of this.lists) b.destroy();
        this.lists = ['a', 'b', 'fresh'].map((n) =>
          d.createBuffer({ label: `beads list ${n}`, size: size * 4, usage: GPUBufferUsage.STORAGE }),
        );
        let base = 0;
        for (let i = 0; i < BINS; i++) {
          this.caps[i] = caps[i];
          this.bases[i] = base;
          base += caps[i];
        }
        // The old lists are gone, so nothing is known to be visible.
        for (const a of this.nextArgs) d.queue.writeBuffer(a, 0, new Uint32Array(24));
      }
      this.work?.destroy();
      this.work = d.createBuffer({
        label: 'beads work', size: (cap / CLUSTER) * 4, usage: GPUBufferUsage.STORAGE,
      });
    }
    if (this.boundGeneration === s.generation && this.boundOutputs === this.outputs) return;
    const group = (layout: GPUBindGroupLayout, ...r: (GPUBuffer | GPUTextureView)[]) =>
      d.createBindGroup({
        layout,
        entries: r.map((x, binding) => ({
          binding, resource: 'size' in x ? { buffer: x } : x,
        })),
      });
    const hizAll = this.hiz.createView();
    this.bView = group(this.g0, this.viewBuffer, s.beads);
    this.bLists = this.lists.map((l) => group(this.g1List, l));
    // Frame parity f draws list f first and fills list 1 - f for the next frame.
    this.bCull = [0, 1].map((f) =>
      group(this.g1Cull, s.clusters, s.stamps, this.work, this.counters, this.lists[2],
        this.lists[1 - f], hizAll));
    this.bArgs = [0, 1].map((f) =>
      group(this.g1Args, this.counters, this.args, this.lists[2], this.lists[1 - f],
        this.nextArgs[1 - f]));
    this.bSurface = group(this.g1Surface, this.lookBuffer, this.ids.createView(),
      this.depth.createView(), this.shadow.view, this.normals.createView(),
      this.colors.createView(), this.depths.createView(), this.sky.view, s.marks);
    this.hizBinds = [];
    const depthView = this.depth.createView();
    const level = (i: number) => this.hiz.createView({ baseMipLevel: i, mipLevelCount: 1 });
    for (let i = 0; i < this.hizMips; i++) {
      // The first level reads the depth buffer; binding 2 just needs some other level there.
      this.hizBinds.push(group(this.hizLayout, depthView, level(i), level(i === 0 ? 1 : i - 1)));
    }
    this.boundGeneration = s.generation;
    this.boundOutputs = this.outputs;
  }

  private writeView(cam: CameraView): void {
    const f = new Float32Array(this.viewData);
    const u = new Uint32Array(this.viewData);
    const p = cam.viewProjection;
    const mv = cam.modelView;
    // Same picture, but depth is near / distance: 1 at the near plane, 0 at infinity.
    const vp = new Float64Array(16);
    for (let c = 0; c < 4; c++) {
      vp[c * 4] = p[c * 4];
      vp[c * 4 + 1] = p[c * 4 + 1];
      vp[c * 4 + 2] = c === 3 ? cam.near : 0;
      vp[c * 4 + 3] = p[c * 4 + 3];
    }
    f.set(vp, 0);
    f.set(invert(vp), 16);
    const scale = Math.hypot(mv[0], mv[1], mv[2]);
    for (let c = 0; c < 3; c++) {
      f.set([mv[c * 4] / scale, mv[c * 4 + 1] / scale, mv[c * 4 + 2] / scale], 32 + c * 4);
    }
    const eye = [0, 1, 2].map(
      (a) => -(mv[a * 4] * mv[12] + mv[a * 4 + 1] * mv[13] + mv[a * 4 + 2] * mv[14]) / scale ** 2,
    );
    f.set([eye[0], eye[1], eye[2], 1], 44);
    f.set([this.width, this.height, (cam.focal * this.height) / 2, cam.near], 48);
    u.set([this.first, Math.min(this.end, this.store.count), this.frame, this.hizMips], 52);
    f.set([this.hizW, this.hizH, this.nearPx, this.midPx], 56);
    u.set(this.bases, 60);
    u.set(this.caps, 64);
    u.set(new Uint32Array(placeData(this.loose)), PLACE_AT / 4);
    this.device.queue.writeBuffer(this.viewBuffer, 0, this.viewData);
  }

  private writeLook(): void {
    const l = this.look;
    const f = new Float32Array(LOOK_BYTES / 4);
    const n = Math.hypot(...l.toLight);
    f.set([l.toLight[0] / n, l.toLight[1] / n, l.toLight[2] / n, l.lightSize], 0);
    f.set(this.shadow.lookup(), 4);
    f.set(this.shadow.mm, 20);
    f[23] = l.shadows && this.shadow.fitted ? 1 : 0;
    l.tools.forEach((c, i) => f.set(c, 24 + i * 4));
    const o = 24 + COLORS * 4;
    l.kinds.slice(0, 16).forEach((c, i) => f.set(c, o + i * 4));
    const [low, high] = l.colorBy === 'miss' ? l.missRange : l.tempRange;
    f.set([low, high, ['tool', 'kind', 'temperature', 'miss'].indexOf(l.colorBy), 0], o + 64);
    f.set([l.roughness, l.grain, l.unevenness, l.picked + 1], o + 68);
    f.set(this.sky.lookup(), o + 72);
    f.set(this.sky.mm, o + 88);
    f[o + 91] = l.shadows && this.sky.fitted ? 1 : 0;
    this.device.queue.writeBuffer(this.lookBuffer, 0, f);
  }

  /** True while a shadow map still shows other beads than the picture does. Draw more frames and it
   * catches up. */
  get catchingUp(): boolean {
    const end = Math.max(Math.min(this.end, this.store.count), this.first);
    return this.look.shadows && this.store.count > 0 &&
      [this.shadow, this.sky].some((m) => m.dirty || m.drawnFrom !== this.first || m.drawnTo !== end || m.place !== this.loose);
  }

  /** Brings a shadow map to the beads now visible, or as far as one frame allows. */
  private updateMap(e: GPUCommandEncoder, map: DepthMap, visibleEnd: number): void {
    const first = this.first;
    const end = Math.max(visibleEnd, first);
    const step = this.mapStep;
    if (map.dirty || !map.fitted) {
      // Another light, another size or another plate: nothing in it is any use.
      if (this.redrewMaps && map.fitted) return;
      this.redrewMaps = true;
      const { lo, hi } = this.mapBox();
      map.fit(lo, hi);
      map.dirty = false;
      map.forget(first);
      map.place = this.loose;
      this.extendMap(e, map, first, first, end, true);
      return;
    }
    if (map.place !== this.loose) {
      const from = Math.min(map.place?.from ?? Infinity, this.loose?.from ?? Infinity);
      if (map.drawnTo > from) {
        // The loose print moved, maybe not for the last time: all of it again, without copies on the
        // way. In a huge print one map a frame, so the other shows where it was a frame ago.
        const long = end - first > step / 4;
        if (long && this.redrewMaps) return;
        this.redrewMaps ||= long;
        map.forget(first);
        map.place = this.loose;
        this.extendMap(e, map, first, first, end, true, false);
        return;
      }
      map.forget(first);
      map.place = this.loose;
    }
    if (map.drawnFrom === first && end >= map.drawnTo && end - map.drawnTo <= step) {
      if (map.savedFrom !== first) map.forget(first);
      map.goal = null;
      if (end > map.drawnTo) this.extendMap(e, map, first, map.drawnTo, end, false);
      return;
    }
    // One long job a frame is enough: the other map catches up in the next one.
    if (this.redrewMaps) return;
    this.redrewMaps = true;
    // A job for another first bead is finished before a new one starts, or dragging the lower layer
    // slider would never get anywhere.
    const goal = map.goal && map.goal.first !== first ? map.goal : { first, end };
    if (map.savedFrom !== goal.first) map.forget(goal.first);
    const from = map.before(goal.end);
    const at = from?.end ?? goal.first;
    if (goal.end - at <= step) {
      if (from) map.copy(e, from.texture, map.texture);
      this.extendMap(e, map, goal.first, at, goal.end, !from);
      map.goal = null;
      return;
    }
    // Too far for one frame: make the next copy on the way there. Meanwhile the map stays as it was.
    map.goal = goal;
    const [now, steps] = this.stepsOf(goal.first, goal.end);
    const next = map.save(at + step, step, now, steps);
    if (from) map.copy(e, from.texture, next);
    this.mapRange(map, goal.first, goal.end);
    this.drawMap(e, map, next.createView(), goal.first, at, at + step, !from);
  }

  /** How many whole steps in `end` is, and how many the print has. */
  private stepsOf(first: number, end: number): [number, number] {
    return [Math.floor((end - first) / this.mapStep), Math.floor((this.store.count - first) / this.mapStep)];
  }

  /** Draws beads `from` to `end` on top of a map that has `first` to `from`, leaving copies. */
  private extendMap(
    e: GPUCommandEncoder, map: DepthMap, first: number, from: number, end: number, clear: boolean, copies = true,
  ): void {
    const step = this.mapStep;
    const [now, steps] = this.stepsOf(first, end);
    this.mapRange(map, first, end);
    let at = from;
    for (let k = Math.floor((from - first) / step) + 1; copies && k <= now; k++) {
      if (!DepthMap.keeps(k, now, steps)) continue;
      const stop = first + k * step;
      this.drawMap(e, map, map.view, first, at, stop, clear && at === from);
      map.copy(e, map.texture, map.save(stop, step, now, steps));
      at = stop;
    }
    if (at < end || (clear && at === from)) this.drawMap(e, map, map.view, first, at, end, clear && at === from);
    map.drawnFrom = first;
    map.drawnTo = end;
  }

  private mapRange(map: DepthMap, first: number, end: number): void {
    this.device.queue.writeBuffer(map.uniform, 208, new Uint32Array([first, end]));
    this.device.queue.writeBuffer(map.uniform, PLACE_AT, placeData(map.place));
    if (map.generation === this.store.generation) return;
    map.bind = this.device.createBindGroup({
      layout: this.g0,
      entries: [
        { binding: 0, resource: { buffer: map.uniform } },
        { binding: 1, resource: { buffer: this.store.beads } },
      ],
    });
    map.generation = this.store.generation;
  }

  private drawMap(
    e: GPUCommandEncoder, map: DepthMap, view: GPUTextureView,
    first: number, from: number, to: number, clear: boolean,
  ): void {
    const pass = e.beginRenderPass({
      label: 'beads map',
      colorAttachments: [],
      depthStencilAttachment: {
        view, depthClearValue: 0, depthLoadOp: clear ? 'clear' : 'load', depthStoreOp: 'store',
      },
      timestampWrites: this.timing?.('maps'),
    });
    // Whole batches, counted from the first bead. Drawing a few beads twice changes nothing.
    const a = Math.floor((from - first) / this.batch);
    const b = Math.ceil((to - first) / this.batch);
    pass.setPipeline(this.pMap);
    pass.setBindGroup(0, map.bind!);
    pass.setBindGroup(1, this.bLists[0]);
    pass.setIndexBuffer(this.indexBuffers[0], 'uint16');
    if (b > a) pass.drawIndexed(this.shapes[0].indices.length, b - a, 0, 0, a);
    pass.end();
  }

  /** Around all beads, as laid and where the loose ones are now. */
  private box(): { lo: number[]; hi: number[] } {
    const lo = this.store.lo.slice();
    const hi = this.store.hi.slice();
    const p = this.loose;
    const b = p && this.store.boxFrom(p.from);
    if (p && b) {
      const c = Math.cos(p.turn);
      const s = Math.sin(p.turn);
      for (const x of [b.lo[0], b.hi[0]]) {
        for (const y of [b.lo[1], b.hi[1]]) {
          [c * x - s * y + p.x, s * x + c * y + p.y].forEach((v, a) => {
            lo[a] = Math.min(lo[a], v);
            hi[a] = Math.max(hi[a], v);
          });
        }
      }
    }
    return { lo, hi };
  }

  /** The box to fit a map to, with headroom so a growing print doesn't redraw it every layer. */
  private mapBox(): { lo: number[]; hi: number[] } {
    const { lo, hi } = this.box();
    const e = this.expected;
    for (let a = 0; a < 3; a++) {
      if (e) {
        lo[a] = Math.min(lo[a], e.lo[a]);
        hi[a] = Math.max(hi[a], e.hi[a]);
      }
    }
    return { lo, hi };
  }
  /** The finished size, if known, and what the maps are being fitted to. */
  given: { lo: number[]; hi: number[] } | null = null;
  private expected: { lo: number[]; hi: number[] } | null = null;
  private fittedBox: { lo: number[]; hi: number[] } | null = null;

  private checkBox(): void {
    const { lo, hi } = this.box();
    const f = this.fittedBox;
    if (f && [0, 1, 2].every((a) => lo[a] >= f.lo[a] && hi[a] <= f.hi[a])) return;
    // Outgrew it: leave room, so this happens a handful of times in a whole print.
    const pad = [0, 1, 2].map((a) => Math.max((hi[a] - lo[a]) * 0.15, 5));
    const box = { lo: lo.map((v, a) => v - pad[a]), hi: hi.map((v, a) => v + pad[a]) };
    box.lo[2] = Math.min(0, lo[2]);
    this.fittedBox = box;
    const g = this.given;
    this.expected = g
      ? { lo: box.lo.map((v, a) => Math.min(v, g.lo[a])), hi: box.hi.map((v, a) => Math.max(v, g.hi[a])) }
      : box;
    this.refreshMaps();
  }

  /** Draws everything into the output textures. Call once per frame, before the scene reads them. */
  render(cam: CameraView): void {
    if (this.width === 0) return;
    this.bind();
    const d = this.device;
    const end = Math.min(this.end, this.store.count);
    this.redrewMaps = false;
    const e = d.createCommandEncoder({ label: 'beads' });
    if (this.look.shadows && this.store.count > 0) {
      this.checkBox();
      this.shadow.dir = this.look.toLight;
      const order = this.frame % 2 ? [this.shadow, this.sky] : [this.sky, this.shadow];
      for (const map of order) this.updateMap(e, map, end);
    }
    this.frame++;
    this.writeView(cam);
    this.writeLook();

    if (this.technique === 'culled') this.drawCulled(e, end);
    else this.drawAll(e, end, this.technique === 'boxes' ? 0 : 2);

    const c = e.beginComputePass({ label: 'beads surface', timestampWrites: this.timing?.('surface') });
    c.setPipeline(this.pSurface);
    c.setBindGroup(0, this.bView);
    c.setBindGroup(1, this.bSurface);
    c.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
    c.end();
    let stats = false;
    if (!this.readingStats && this.technique === 'culled' && this.frame % 16 === 0) {
      e.copyBufferToBuffer(this.counters, 0, this.statBuffer, 0, 48);
      stats = true;
    }
    d.queue.submit([e.finish()]);
    if (stats) void this.readStats();
  }

  private target(clear: boolean, label: string): GPURenderPassDescriptor {
    return {
      label: `beads ${label}`,
      colorAttachments: [{
        view: this.ids.createView(), clearValue: [0, 0, 0, 0],
        loadOp: clear ? 'clear' : 'load', storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: this.depth.createView(), depthClearValue: 0,
        depthLoadOp: clear ? 'clear' : 'load', depthStoreOp: 'store',
      },
      timestampWrites: this.timing?.(label),
    };
  }

  private drawCulled(e: GPUCommandEncoder, end: number): void {
    const f = this.flip;
    e.clearBuffer(this.counters);
    // 1. What was visible last frame.
    let r = e.beginRenderPass(this.target(true, 'draw known'));
    r.setBindGroup(0, this.bView);
    r.setBindGroup(1, this.bLists[f]);
    this.drawBins(r, this.nextArgs[f]);
    r.end();
    // 2. How far away each patch of the picture is.
    let c = e.beginComputePass({ label: 'beads hiz', timestampWrites: this.timing?.('hiz') });
    for (let i = 0; i < this.hizMips; i++) {
      c.setPipeline(i === 0 ? this.pHizFirst : this.pHizDown);
      c.setBindGroup(0, this.hizBinds[i]);
      c.dispatchWorkgroups(
        Math.ceil(Math.max(this.hizW >> i, 1) / 8), Math.ceil(Math.max(this.hizH >> i, 1) / 8));
    }
    c.end();
    // 3. Test every group of 16 against it, then the beads of the groups that pass.
    c = e.beginComputePass({ label: 'beads cull', timestampWrites: this.timing?.('cull') });
    c.setBindGroup(0, this.bView);
    c.setBindGroup(1, this.bCull[f]);
    c.setPipeline(this.pCullClusters);
    const groups = Math.ceil(end / CLUSTER) - Math.floor(this.first / CLUSTER);
    if (groups > 0) c.dispatchWorkgroups(Math.ceil(groups / 64));
    c.setPipeline(this.pDispatch);
    c.setBindGroup(1, this.bArgs[f]);
    c.dispatchWorkgroups(1);
    c.end();
    c = e.beginComputePass({ label: 'beads cull 2', timestampWrites: this.timing?.('cull beads') });
    c.setBindGroup(0, this.bView);
    c.setBindGroup(1, this.bCull[f]);
    c.setPipeline(this.pCullBeads);
    c.dispatchWorkgroupsIndirect(this.args, 0);
    c.setPipeline(this.pDraw);
    c.setBindGroup(1, this.bArgs[f]);
    c.dispatchWorkgroups(1);
    c.end();
    // 4. What came into view.
    r = e.beginRenderPass(this.target(false, 'draw new'));
    r.setBindGroup(0, this.bView);
    r.setBindGroup(1, this.bLists[2]);
    this.drawBins(r, this.args);
    r.end();
    this.flip = 1 - f;
  }

  private drawBins(r: GPURenderPassEncoder, args: GPUBuffer): void {
    // Nearest first, so they hide the rest.
    for (let i = BINS - 1; i >= 0; i--) {
      r.setPipeline(this.pBins[i]);
      r.setIndexBuffer(this.indexBuffers[i], 'uint16');
      r.drawIndexedIndirect(args, (4 + i * 5) * 4);
    }
  }

  private drawAll(e: GPUCommandEncoder, end: number, bin: number): void {
    const r = e.beginRenderPass(this.target(true, 'draw all'));
    r.setBindGroup(0, this.bView);
    r.setBindGroup(1, this.bLists[0]);
    r.setPipeline(this.pAll[bin]);
    r.setIndexBuffer(this.indexBuffers[bin], 'uint16');
    r.drawIndexed(this.shapes[bin].indices.length, Math.ceil((end - this.first) / this.batch));
    r.end();
  }

  private async readStats(): Promise<void> {
    this.readingStats = true;
    try {
      await this.statBuffer.mapAsync(GPUMapMode.READ);
      const u = new Uint32Array(this.statBuffer.getMappedRange());
      this.drawn = [u[8], u[9], u[10], u[11]];
      this.testedGroups = u[0];
      this.statBuffer.unmap();
    } catch {
      // The device went away; nothing to measure.
    }
    this.readingStats = false;
  }

  /** The bead at a pixel of the last frame, or -1. */
  async pick(x: number, y: number): Promise<{ index: number; record: ArrayBuffer } | null> {
    x = Math.floor(x);
    y = Math.floor(y);
    if (this.picking || x < 0 || y < 0 || x >= this.width || y >= this.height) return null;
    this.picking = true;
    try {
      const read = async (copy: (e: GPUCommandEncoder) => void, offset: number, size: number) => {
        const e = this.device.createCommandEncoder();
        copy(e);
        this.device.queue.submit([e.finish()]);
        await this.pickBuffer.mapAsync(GPUMapMode.READ);
        const out = this.pickBuffer.getMappedRange().slice(offset, offset + size);
        this.pickBuffer.unmap();
        return out;
      };
      const id = new Uint32Array(await read((e) => e.copyTextureToBuffer(
        { texture: this.ids, origin: [x, y] }, { buffer: this.pickBuffer, bytesPerRow: 256 }, [1, 1],
      ), 0, 4))[0];
      if (id === 0 || id > this.store.count) return null;
      const record = await read(
        (e) => e.copyBufferToBuffer(this.store.beads, (id - 1) * 32, this.pickBuffer, 256, 32),
        256, 32);
      return { index: id - 1, record };
    } finally {
      this.picking = false;
    }
  }

  /** Copies beads back from the graphics card, as they came in. */
  async read(first: number, count: number): Promise<ArrayBuffer> {
    const n = Math.max(0, Math.min(count, this.store.count - first));
    if (n === 0) return new ArrayBuffer(0);
    const to = this.device.createBuffer({
      label: 'beads read', size: n * 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const e = this.device.createCommandEncoder();
      e.copyBufferToBuffer(this.store.beads, first * 32, to, 0, n * 32);
      this.device.queue.submit([e.finish()]);
      await to.mapAsync(GPUMapMode.READ);
      return to.getMappedRange().slice(0);
    } finally {
      to.destroy();
    }
  }

  dispose(): void {
    this.store.dispose();
    this.shadow.dispose();
    this.sky.dispose();
    for (const b of [this.viewBuffer, this.lookBuffer, this.counters, this.args, ...this.nextArgs,
      ...this.lists, this.work, ...this.indexBuffers, this.pickBuffer, this.statBuffer]) b?.destroy();
    for (const t of [this.ids, this.depth, this.hiz, this.normals, this.colors, this.depths]) t?.destroy();
  }
}

function invert(m: Float64Array): Float64Array {
  // Gauss-Jordan on a 4x4; runs once per frame.
  const a = Array.from({ length: 4 }, (_, r) =>
    [...Array.from({ length: 4 }, (_, c) => m[c * 4 + r]), ...[0, 1, 2, 3].map((c) => (c === r ? 1 : 0))]);
  for (let c = 0; c < 4; c++) {
    let p = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const k = a[c][c];
    for (let j = 0; j < 8; j++) a[c][j] /= k;
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const g = a[r][c];
      if (g !== 0) for (let j = 0; j < 8; j++) a[r][j] -= g * a[c][j];
    }
  }
  const o = new Float64Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = a[r][c + 4];
  return o;
}
