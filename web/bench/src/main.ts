// The bench page: a print on a bed in a small lit room, with three.js doing lighting, ambient
// occlusion and temporal anti-aliasing. Open it by hand to look around, or let
// tools/bench.mts drive it through window.bench.
//
//   /?file=target-1_5m            look around: drag, wheel, click a bead, move the sliders
//   &bare=1                       no panel
//   &technique=culled|boxes|tubes  &batch=128  &post=0
//   &post=none&msaa=1             straight to the screen, with multisampling

import {
  ACESFilmicToneMapping, BoxGeometry, Color, DirectionalLight, Mesh, MeshStandardNodeMaterial,
  NeutralToneMapping, PCFShadowMap, PerspectiveCamera, PMREMGenerator, RenderPipeline, Scene, Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import {
  float, mrt, mx_noise_float, normalView, output, packNormalToRGB, pass, positionWorld, sample,
  unpackRGBToNormal, vec3, velocity,
} from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { createBeads, requestBeadDevice, type Technique } from '../../src/beads/index.ts';
import { GpuClock, percentile } from './clock.ts';

const q = new URLSearchParams(location.search);
const bare = q.get('bare') === '1';
if (bare) document.body.classList.add('bare');

const adapter = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }))!;
const device = await requestBeadDevice(adapter);
const errors: string[] = [];
device.addEventListener('uncapturederror', (e) => {
  if (errors.length < 20) errors.push(e.error.message.slice(0, 1500));
  console.error(e.error.message);
});
void device.lost.then((i) => errors.push(`device lost: ${i.message}`));

const renderer = new WebGPURenderer({ device, antialias: q.get('msaa') === '1' } as any);
await renderer.init();
renderer.setPixelRatio(1);
const W = Number(q.get('w')) || innerWidth;
const H = Number(q.get('h')) || innerHeight;
renderer.setSize(W, H);
renderer.toneMapping = q.get('tone') === 'aces' ? ACESFilmicToneMapping : NeutralToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
document.body.append(renderer.domElement);

const scene = new Scene();
scene.background = new Color(0x15171a);
const pmrem = new PMREMGenerator(renderer as any);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
scene.environmentIntensity = 0.42;

const camera = new PerspectiveCamera(32, W / H, 0.0008, 20);
const sun = new DirectionalLight(0xfff3e4, 2.8);
sun.position.set(-0.3, 0.55, 0.5);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
Object.assign(sun.shadow.camera, { left: -0.4, right: 0.4, top: 0.4, bottom: -0.4, near: 0.01, far: 3 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);

const SIZE = 330;
const beads = createBeads(renderer, {
  capacity: Number(q.get('capacity')) || 300_000,
  batch: Number(q.get('batch')) || 128,
});
beads.object.scale.setScalar(0.001);
beads.object.rotation.x = -Math.PI / 2;
beads.object.position.set((-SIZE / 2) * 0.001, 0, (SIZE / 2) * 0.001);
scene.add(beads.object);
beads.setLight(sun);
beads.core.technique = (q.get('technique') as Technique) ?? 'culled';
beads.setToolColor(0, q.get('hex') ? `#${q.get('hex')}` : '#1467c4', 0.45);

// A textured steel sheet under the print.
const sheet = new MeshStandardNodeMaterial();
{
  const p = (positionWorld as any).mul(2600);
  const fleck = (mx_noise_float as any)(vec3(p.x, p.z, 0)).mul(0.5).add(0.5);
  sheet.colorNode = vec3(0.034, 0.033, 0.032).mul(fleck.mul(0.7).add(0.65)) as any;
  sheet.roughnessNode = float(0.62).add(fleck.mul(0.18)) as any;
  sheet.metalness = 0.15;
  sheet.receivedShadowNode = beads.shadowFor() as any;
}
const plate = new Mesh(new BoxGeometry(0.36, 0.004, 0.36), sheet);
plate.position.y = -0.002;
plate.receiveShadow = true;
plate.castShadow = true;
scene.add(plate);
const floor = new Mesh(
  new BoxGeometry(3, 0.01, 3), new MeshStandardNodeMaterial({ color: 0x2c2f33, roughness: 0.9 }));
floor.position.y = -0.03;
floor.receiveShadow = true;
scene.add(floor);

// Lighting passes, as the workshop scene will likely use.
const pipeline = new RenderPipeline(renderer);
if (q.get('post') !== '0') {
  const p = pass(scene, camera);
  p.setMRT(mrt({ output, normal: packNormalToRGB(normalView as any), velocity } as any));
  const color = p.getTextureNode('output');
  const depth = p.getTextureNode('depth');
  const packed = p.getTextureNode('normal');
  const motion = p.getTextureNode('velocity');
  const normal = sample((uv: any) => (unpackRGBToNormal as any)((packed as any).sample(uv)));
  const occlusion = ao(depth as any, normal as any, camera);
  occlusion.resolutionScale = 0.5;
  occlusion.radius.value = 0.006;
  occlusion.thickness.value = 0.004;
  occlusion.samples.value = 12;
  (occlusion as any).useTemporalFiltering = true;
  const shade = (occlusion.getTextureNode() as any).r.mul(0.45).add(0.55); // beads bring their own
  const lit = q.get('ao') === '0' ? color : q.get('ao') === 'show' ? vec3(shade) : (color as any).mul(vec3(shade));
  pipeline.outputNode = q.get('taa') === '0' ? lit : (traa(lit, depth as any, motion as any, camera) as any);
} else {
  pipeline.outputNode = pass(scene, camera) as any;
}

const clock = new GpuClock(device);
beads.core.timing = clock.pass;
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = false;

function draw(): void {
  // three.js draws the scene once per "frame" and counts frames by animation callback. Counting here
  // makes every call to draw() really draw, however it's paced.
  (renderer as any)._nodes.nodeFrame.update();
  clock.begin();
  if (q.get('post') === 'none') renderer.render(scene, camera);
  else pipeline.render();
  clock.end();
}
const settled = () => device.queue.onSubmittedWorkDone();

// --- loading --------------------------------------------------------------------------------
async function load(name: string) {
  // Recorded from a simulator (tools/record.mts): its colors come along.
  const info = await fetch(`/data/${name}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  for (const [n, color] of Object.entries<string>(info?.colors ?? {})) beads.setToolColor(+n, color, 0.3);
  const t0 = performance.now();
  const res = await fetch(`/data/${name}.beads`);
  if (!res.ok || !res.body) throw new Error(`no such file: ${name}`);
  beads.core.store.reserve(Number(res.headers.get('content-length')) / 32);
  // Fixed-size blocks: whole records, and one small buffer however long the print is.
  const block = new Uint8Array(8 << 20);
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    let at = 0;
    while (value && at < value.length) {
      const k = Math.min(block.length - n, value.length - at);
      block.set(value.subarray(at, at + k), n);
      n += k;
      at += k;
      if (n === block.length) {
        beads.append(block);
        n = 0;
      }
    }
    if (done) break;
  }
  if (n > 0) beads.append(block.subarray(0, n));
  const t1 = performance.now();
  setPose(fullPose(0.6, 0.42));
  draw();
  await settled();
  return {
    beads: beads.count, layers: beads.layers.length, loadMs: Math.round(t1 - t0),
    firstFrameMs: Math.round(performance.now() - t1), bytes: Math.round(beads.stats().bytes),
  };
}

// --- camera ---------------------------------------------------------------------------------
const toScene = (p: number[]) => {
  beads.object.updateMatrixWorld();
  return new Vector3(p[0], p[1], p[2]).applyMatrix4(beads.object.matrixWorld);
};

/** Where a point of the print, in printer mm, lands in the picture. */
function pixelOf(p: number[]): [number, number] {
  const v = toScene(p).project(camera);
  return [(v.x * 0.5 + 0.5) * W, (0.5 - v.y * 0.5) * H];
}

interface Pose { eye: Vector3; at: Vector3 }
function setPose(p: Pose): void {
  camera.position.copy(p.eye);
  controls.target.copy(p.at);
  camera.lookAt(p.at);
  camera.updateMatrixWorld();
}

/** From one point to another, both in printer mm. */
function lookFrom(eye: number[], at: number[]): void {
  setPose({ eye: toScene(eye), at: toScene(at) });
}

/** The whole print, filling the picture, from an angle around it and one above the bed. */
function fullPose(turn: number, tilt: number, fill = 0.92): Pose {
  const { lo, hi } = beads.core.store;
  const mid = [0, 1, 2].map((a) => (lo[a] + hi[a]) / 2);
  const dir = new Vector3(
    Math.sin(turn) * Math.cos(tilt), Math.sin(tilt), Math.cos(turn) * Math.cos(tilt));
  const at = toScene(mid);
  const probe = camera.clone();
  let d = 3;
  for (let i = 0; i < 12; i++) {
    probe.position.copy(at).addScaledVector(dir, d);
    probe.lookAt(at);
    probe.updateMatrixWorld();
    let most = 0;
    for (let c = 0; c < 8; c++) {
      const v = toScene([c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]]);
      v.project(probe);
      most = Math.max(most, Math.abs(v.x), Math.abs(v.y));
    }
    d *= most / fill;
  }
  return { eye: at.clone().addScaledVector(dir, d), at };
}

interface Spot { at: Vector3; out: Vector3; along: Vector3 }
/** A point on an outer wall that faces the full view, found by asking what's drawn there. */
async function findWall(): Promise<Spot> {
  setPose(fullPose(0.6, 0.42));
  for (let i = 0; i < 4; i++) draw();
  for (let i = 0; i < 400; i++) {
    const r = Math.sqrt(i / 400) * 0.3;
    const a = i * 2.399963;
    const hit = await beads.pick(W * (0.5 + r * Math.cos(a)), H * (0.5 + r * Math.sin(a)));
    if (!hit || hit.kind !== 'outer wall') continue;
    if (Math.hypot(hit.to[0] - hit.from[0], hit.to[1] - hit.from[1]) < 0.4) continue;
    const at = toScene([0, 1, 2].map((k) => (hit.from[k] + hit.to[k]) / 2));
    const along = toScene(hit.to).sub(toScene(hit.from)).normalize();
    const out = new Vector3().crossVectors(along, new Vector3(0, 1, 0)).normalize();
    if (out.dot(camera.position.clone().sub(at)) < 0) out.negate();
    return { at, out, along };
  }
  const p = fullPose(0.6, 0.42);
  const out = p.eye.clone().sub(p.at).setY(0).normalize();
  return { at: p.at, out, along: new Vector3(out.z, 0, -out.x) };
}

let wall: Spot | null = null;
const mix = (a: Pose, b: Pose, t: number): Pose => {
  const s = t * t * (3 - 2 * t);
  return { eye: a.eye.clone().lerp(b.eye, s), at: a.at.clone().lerp(b.at, s) };
};
/** Around a spot on a wall: distance in mm, sideways and up in radians from straight out. */
function near(s: Spot, mm: number, side: number, lift: number, slide = 0): Pose {
  const dir = s.out.clone().multiplyScalar(Math.cos(side) * Math.cos(lift))
    .addScaledVector(s.along, Math.sin(side) * Math.cos(lift))
    .addScaledVector(new Vector3(0, 1, 0), Math.sin(lift));
  const at = s.at.clone().addScaledVector(s.along, slide * 0.001);
  return { eye: at.clone().addScaledVector(dir, mm * 0.001), at };
}

type Leg = 'full' | 'approach' | 'close' | 'grazing' | 'cutaway';
const LEGS: Leg[] = ['full', 'approach', 'close', 'grazing', 'cutaway'];
function pose(leg: Leg, t: number): Pose {
  const s = wall!;
  if (leg === 'full') return fullPose(0.6 + (t - 0.5) * 2.4, 0.42);
  if (leg === 'approach') return mix(fullPose(1.8, 0.42), near(s, 22, 0.35, 0.3), t);
  if (leg === 'close') return near(s, 22 - 12 * t, 0.35 - 0.7 * t, 0.3, t * 6);
  if (leg === 'grazing') return near(s, 30, 1.42, 0.12 + 0.1 * t, t * 10);
  return fullPose(0.6 + t * 0.8, 1.0);
}

// --- measuring ------------------------------------------------------------------------------
// [median, 95th, 99th percentile]
const three = (v: number[]) => [0.5, 0.95, 0.99].map((p) => +percentile(v, p).toFixed(2));
/** Which frames were slow, and in what. */
const slowest = (g: Record<string, number>[]) => g.map((f, i) => ({ i, f }))
  .sort((a, b) => b.f.frame - a.f.frame).slice(0, 3)
  .map(({ i, f }) => `#${i}: ` + Object.entries(f).filter((e) => e[1] > 0.5).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', '));
const maps = (g: Record<string, number>[]) => three(g.map((f) => f.maps ?? 0));
type Pace = 'serial' | 'raf';

/** One stretch of the camera path. `serial`: each frame waits for the graphics card, so its time is
 * the processor's part plus the card's, with nothing hidden in a queue. `raf`: as a page runs, one
 * frame per animation callback. */
async function runLeg(leg: Leg, frames: number, mode: Pace) {
  const cut = leg === 'cutaway';
  if (cut) beads.setVisibleLayers(0, Math.floor(beads.layers.length * 0.5));
  for (let i = 0; i < 20; i++) {
    setPose(pose(leg, 0));
    draw();
    await settled();
  }
  await clock.drain();
  const cpu: number[] = [];
  const wallMs: number[] = [];
  const drawn = [0, 0, 0, 0];
  beads.core.drawn = [0, 0, 0, 0];
  let groups = 0;
  let last = performance.now();
  for (let i = 0; i < frames; i++) {
    setPose(pose(leg, i / (frames - 1)));
    const t0 = performance.now();
    draw();
    cpu.push(performance.now() - t0);
    if (mode === 'serial') await settled();
    else await new Promise(requestAnimationFrame);
    const now = performance.now();
    wallMs.push(now - (mode === 'serial' ? t0 : last));
    last = now;
    beads.stats().drawn.forEach((n, k) => (drawn[k] = Math.max(drawn[k], n)));
    groups = Math.max(groups, beads.core.testedGroups);
  }
  const g = await clock.drain();
  const passes: Record<string, number> = {};
  for (const k of new Set(g.flatMap((f) => Object.keys(f)))) {
    passes[k] = +percentile(g.map((f) => f[k] ?? 0), 0.5).toFixed(3);
  }
  if (cut) beads.setVisibleLayers();
  return { leg, cpuMs: three(cpu), frameMs: three(wallMs), gpuMs: three(g.map((f) => f.frame)), passes, drawn, groups, slowest: slowest(g) };
}

/** Beads arriving in small groups while the camera moves, starting from part of a finished print.
 * The capacity is set so the buffers must be enlarged halfway: the worst moment. */
async function runGrowth(perSecond: number, seconds: number, startAt: number) {
  const store = beads.core.store;
  const from = Math.floor(beads.count * startAt);
  const need = Math.min(beads.count - from, Math.ceil(perSecond * seconds));
  const read = device.createBuffer({
    size: need * 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const e = device.createCommandEncoder();
  e.copyBufferToBuffer(store.beads, from * 32, read, 0, need * 32);
  device.queue.submit([e.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const later = read.getMappedRange().slice(0);
  read.destroy();
  store.count = from;
  store.layers = store.layers.filter((l) => l.first < from);
  beads.core.refreshMaps();
  setPose(fullPose(0.6, 0.6));
  for (let i = 0; i < 30; i++) {
    draw();
    await new Promise(requestAnimationFrame);
  }
  await clock.drain();
  const real = store.capacity;
  store.capacity = Math.ceil((from + need / 2) / 16) * 16;
  const append: number[] = [];
  const cpu: number[] = [];
  const work: number[] = [];
  let enlargeMs = 0;
  let enlargeFrameMs = 0;
  let done = 0;
  const t0 = performance.now();
  while (done < need) {
    let enlarged = false;
    const now = performance.now();
    const due = Math.min(need, Math.floor(((now - t0) / 1000) * perSecond));
    if (due > done) {
      const a = performance.now();
      const g = store.generation;
      beads.append(new Uint8Array(later, done * 32, (due - done) * 32), from + done);
      append.push(performance.now() - a);
      if (store.generation !== g) {
        enlarged = true;
        enlargeMs = performance.now() - a;
      }
      done = due;
    }
    setPose(fullPose(0.6 + ((now - t0) / 1000) * 0.1, 0.6));
    const c = performance.now();
    draw();
    cpu.push(performance.now() - c);
    await settled();
    work.push(performance.now() - now);
    if (enlarged) enlargeFrameMs = work[work.length - 1];
    await new Promise(requestAnimationFrame);
  }
  const g = await clock.drain();
  return {
    added: need, onTopOf: from, frames: work.length, capacityBefore: real, capacityAfter: store.capacity,
    enlargeMs: +enlargeMs.toFixed(2), enlargeFrameMs: +enlargeFrameMs.toFixed(2), appendMs: three(append),
    cpuMs: three(cpu), frameMs: three(work), worstFrameMs: +Math.max(...work).toFixed(2), gpuMs: three(g.map((f) => f.frame)), mapsMs: maps(g),
  };
}

/** Time from asking for a different part of the print until its picture is finished. */
async function runRange(kind: 'layers' | 'forward' | 'back' | 'jumps', steps: number) {
  setPose(fullPose(0.6, 0.7));
  for (let i = 0; i < 10; i++) draw();
  await settled();
  await clock.drain();
  const ms: number[] = [];
  const n = beads.count;
  const layers = beads.layers.length;
  for (let i = 0; i < steps; i++) {
    const f = i / (steps - 1);
    const t = performance.now();
    if (kind === 'layers') {
      beads.setVisibleLayers(0, Math.floor((0.5 + 0.5 * Math.sin(f * Math.PI * 4)) * (layers - 1)));
    } else if (kind === 'forward') beads.setVisibleCount(n * f);
    else if (kind === 'back') beads.setVisibleCount(n * (1 - f));
    else beads.setVisibleCount(n * ((i * 0.61803399) % 1));
    draw();
    await settled();
    ms.push(performance.now() - t);
  }
  beads.setVisibleLayers();
  beads.setVisibleCount();
  const g = await clock.drain();
  return {
    kind, steps, frameMs: three(ms), worstMs: +Math.max(...ms).toFixed(2), worstStep: ms.indexOf(Math.max(...ms)),
    gpuMs: three(g.map((f) => f.frame)), mapsMs: maps(g),
  };
}

/** Holds a view until the anti-aliasing has settled. `at`: distance mm, side, lift, slide mm. */
async function still(leg: Leg | 'custom', t: number, at?: [number, number, number, number]) {
  setPose(leg === 'custom' ? near(wall!, ...at!) : pose(leg, t));
  for (let i = 0; i < 48; i++) {
    draw();
    await new Promise(requestAnimationFrame);
  }
  await settled();
}

/** Stops in the middle of a moving stretch, to see what a frame in motion really looks like. */
async function moving(leg: Leg, from: number, to: number, frames: number) {
  for (let i = 0; i < frames; i++) {
    setPose(pose(leg, from + ((to - from) * i) / (frames - 1)));
    draw();
    await new Promise(requestAnimationFrame);
  }
  await settled();
}

const info = adapter.info;
const bench = {
  adapter: {
    vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description,
  },
  size: [W, H], errors, beads, camera, load, runLeg, runGrowth, runRange, still, moving, pixelOf, lookFrom, fullPose, setPose, draw, LEGS,
  settled, scene, sun, renderer,
  async prepare() {
    wall = await findWall();
  },
  ready: false,
};
declare global {
  interface Window { bench: typeof bench }
}
window.bench = bench;

const file = q.get('file');
if (file && !bare) {
  const ui = (id: string) => document.getElementById(id) as HTMLInputElement;
  const got = await load(file);
  const last = got.layers - 1;
  for (const id of ['top', 'bottom']) ui(id).max = String(last);
  ui('top').value = String(last);
  ui('top').oninput = ui('bottom').oninput = () => {
    const top = +ui('top').value;
    beads.setVisibleLayers(+ui('bottom').value, top === last ? Infinity : top);
  };
  ui('count').oninput = () => {
    const f = +ui('count').value / 10000;
    beads.setVisibleCount(f === 1 ? Infinity : f * beads.count);
  };
  ui('color').onchange = () => beads.colorBy(ui('color').value as any);
  let down = [0, 0];
  renderer.domElement.onpointerdown = (e) => (down = [e.offsetX, e.offsetY]);
  renderer.domElement.onclick = async (e) => {
    if (Math.hypot(e.offsetX - down[0], e.offsetY - down[1]) > 4) return;
    const h = await beads.pick(e.offsetX, e.offsetY);
    beads.highlight(h ? h.index : null);
    ui('hit').textContent = h
      ? `Bead ${h.index}, layer ${h.layer + 1}: ${h.kind}, ${h.width.toFixed(2)} × ` +
        `${h.height.toFixed(2)} mm, ${h.temperature} °C`
      : 'Click a bead to see it.';
  };
  let frames = 0;
  let since = performance.now();
  const loop = () => {
    controls.update();
    draw();
    frames++;
    const now = performance.now();
    if (now - since > 1000) {
      const g = clock.frames.splice(0);
      const gpu = percentile(g.map((f) => f.frame), 0.5).toFixed(1);
      ui('info').textContent = `${got.beads.toLocaleString()} beads, ${got.layers} layers · ` +
        `${Math.round((frames * 1000) / (now - since))} fps · graphics ${gpu} ms`;
      frames = 0;
      since = now;
    }
    requestAnimationFrame(loop);
  };
  loop();
}
bench.ready = true;
