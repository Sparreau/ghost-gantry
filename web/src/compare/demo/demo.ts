// A made-up print on a bed, with the compare panel. From web/:
//   npx vite --port 28104 --strictPort
//   http://127.0.0.1:28104/src/compare/demo/index.html?print=shifted
// Prints: good, shifted, bracket (turned, bulging, another part beside it), gear (1.5 million beads).
import {
  BoxGeometry, Color, DirectionalLight, Mesh, MeshStandardNodeMaterial, NeutralToneMapping, PerspectiveCamera,
  PMREMGenerator, RenderPipeline, Scene, Vector3, WebGPURenderer,
} from 'three/webgpu';
import { mrt, output, pass, velocity } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { createBeads, requestBeadDevice } from '../../beads/index.ts';
import { box, circle, print, stl, triangles, type PrintOptions, type Ring, type Shape } from '../fixtures.ts';
import { Compare } from '../index.ts';
import { ComparePanel } from '../panel.ts';

const plate: Ring = [[0, 0], [60, 0], [60, 14], [44, 24], [20, 24], [20, 40], [0, 40]];
const slot: Ring = [[6, 28], [6, 34], [12, 34], [12, 28]];
const bracket: Shape = {
  levels: [0, 16].map((z) => ({ z, rings: [plate, circle(38, 11, 6, 90, true), slot] })),
};
const gear = (r: number, n: number, teeth: number): Ring => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * Math.PI * 2, q = r + Math.sin(a * teeth) * 3;
  return [Math.cos(a) * q, Math.sin(a) * q];
});
const wheel: Shape = {
  levels: [0, 60].map((z) => ({ z, rings: [gear(50, 900, 24), circle(0, 0, 12, 200, true), circle(30, 0, 6, 100, true), circle(-30, 0, 6, 100, true)] })),
};
const cube = box(20, 20, 20);
type Sample = { name: string; title: string; shape: Shape; how: PrintOptions; beside?: [Shape, PrintOptions] };
const samples: Record<string, Sample> = {
  shifted: { name: 'Test cube', title: 'Cube, layer 50 shifted 0.5 mm', shape: cube, how: { at: [165, 165], shift: (l) => (l === 49 ? [0.5, 0] : [0, 0]) } },
  good: { name: 'Test cube', title: 'Cube, as it should be', shape: cube, how: { at: [165, 165] } },
  bracket: {
    name: 'Test bracket', title: 'Bracket, with a bulge', shape: bracket,
    how: { at: [185, 150], turn: 90, longest: 1.5, fatten: (l, x) => (x > 28 && x < 60 ? 0.5 * Math.exp(-(((l - 40) / 14) ** 2)) - 0.22 * Math.exp(-(((l - 66) / 7) ** 2)) : 0) },
    beside: [cube, { at: [120, 165] }],
  },
  gear: { name: 'Test gear', title: 'Gear, 1.5 million beads', shape: wheel, how: { at: [165, 165], turn: 13, longest: 1.1, shift: (l) => (l >= 200 ? [0.25, 0.1] : [0, 0]) } },
};

const adapter = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }))!;
const device = await requestBeadDevice(adapter);
const errors: string[] = [];
device.addEventListener('uncapturederror', (e) => { errors.push(e.error.message.slice(0, 1500)); console.error(e.error.message); });
const renderer = new WebGPURenderer({ device } as any);
await renderer.init();
renderer.setPixelRatio(1);
renderer.toneMapping = NeutralToneMapping;
document.getElementById('view')!.append(renderer.domElement);

const scene = new Scene();
scene.background = new Color(0x1d2024);
scene.environment = new PMREMGenerator(renderer as any).fromScene(new RoomEnvironment(), 0.03).texture;
scene.environmentIntensity = 0.5;
const camera = new PerspectiveCamera(30, 1, 0.005, 20);
const sun = new DirectionalLight(0xfff3e4, 2.4);
sun.position.set(-0.3, 0.55, 0.5);
sun.castShadow = true;
scene.add(sun, sun.target);

const beads = createBeads(renderer, { capacity: 300_000 });
beads.object.scale.setScalar(0.001);
beads.object.rotation.x = -Math.PI / 2;
beads.object.position.set(-0.165, 0, 0.165);
scene.add(beads.object);
beads.setLight(sun);
beads.setToolColor(0, '#c9cccf', 0.1);
const sheet = new MeshStandardNodeMaterial({ color: 0x33353a, roughness: 0.75 });
sheet.receivedShadowNode = beads.shadowFor() as any;
const bed = new Mesh(new BoxGeometry(0.33, 0.004, 0.33), sheet);
bed.position.y = -0.002;
bed.receiveShadow = true;
scene.add(bed);

// As the page does it: see-through things have no part in the motion used for anti-aliasing.
const first = pass(scene, camera), lit = pass(scene, camera);
first.transparent = false;
first.setMRT(mrt({ output, velocity } as any));
const pipeline = new RenderPipeline(renderer);
pipeline.outputNode = traa(lit.getTextureNode() as any, first.getTextureNode('depth') as any, first.getTextureNode('velocity') as any, camera) as any;
const controls = new OrbitControls(camera, renderer.domElement);

const compare = new Compare(beads);
const panel = new ComparePanel(compare);
document.getElementById('ui')!.append(panel.element);
const which = document.getElementById('which') as HTMLSelectElement;
which.append(...Object.entries(samples).map(([value, s]) => new Option(s.title, value)));

const toScene = (p: number[]) => { beads.object.updateMatrixWorld(); return new Vector3(p[0], p[1], p[2]).applyMatrix4(beads.object.matrixWorld); };
/** Both in printer mm. */
function lookFrom(eye: number[], at: number[]): void {
  camera.position.copy(toScene(eye));
  controls.target.copy(toScene(at));
  controls.update();
  wake();
}

async function show(name: string): Promise<void> {
  const s = samples[name] ?? samples.shifted;
  which.value = name in samples ? name : 'shifted';
  beads.clear();
  const all = [print(s.shape, s.how), ...(s.beside ? [print(...s.beside)] : [])];
  for (const p of all) {
    for (let i = 0; i < p.count; i += 65536) beads.append(p.records.subarray(i * 8, Math.min(i + 65536, p.count) * 8) as Float32Array<ArrayBuffer>);
  }
  const { lo, hi } = beads.core.store, mid = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2), far = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  lookFrom([mid[0] + far * 0.9, mid[1] - far * 1.5, mid[2] + far * 0.9], mid);
  await compare.open(new Blob([stl(triangles(s.shape))]), `${s.name}.stl`);
}
which.onchange = () => void show(which.value);

let left = 0;
const wake = () => { left = 40; };
controls.addEventListener('change', wake);
compare.listen((picture) => { if (picture) wake(); });
function draw(): void {
  const { innerWidth: w, innerHeight: h } = window, c = renderer.domElement;
  if (c.width !== w || c.height !== h) { renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); wake(); }
  if (left > 0) { left--; pipeline.render(); }
}
renderer.setAnimationLoop(draw);
addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer?.files[0]; if (f) void compare.open(f); });
addEventListener('dragover', (e) => e.preventDefault());

const demo = {
  beads, compare, camera, errors, lookFrom, show, triangles, stl, samples,
  /** Resolves when the picture is still. */
  async still() { wake(); while (left > 0) await new Promise(requestAnimationFrame); await device.queue.onSubmittedWorkDone(); },
  async ready() { while (!['ready', 'failed', 'waiting'].includes(compare.state.status)) await new Promise((r) => setTimeout(r, 20)); await this.still(); return compare.state; },
};
declare global { interface Window { demo: typeof demo } }
window.demo = demo;
await show(new URLSearchParams(location.search).get('print') ?? 'shifted');
