// The converted CAD on the real rig (web/src/rig), posed by hand. Opened by preview.mts, which
// serves the structure at /structure.json and the models at /models/.
import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Rig, type Structure, type V3 } from '../../../web/src/rig/index.ts';

export interface Pose { xyz?: V3; gantry?: [number, number, number, number]; tap?: number; temps?: Record<string, number>; leds?: Record<string, number[][]> }
export interface View { eye: V3; at: V3; fov?: number; hide?: string }

const canvas = document.getElementById('view') as HTMLCanvasElement;
const gpu = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
if (!gpu) throw new Error('this browser has no WebGPU');
const renderer = new THREE.WebGPURenderer({ canvas, antialias: true });
renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 1.1;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
await renderer.init();
const scene = new THREE.Scene(); scene.background = new THREE.Color(0x2b2f34);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.03).texture; scene.environmentIntensity = 0.9;
const key = new THREE.DirectionalLight(0xfff3e4, 2.6);
key.position.set(0.7, 1.5, 0.9); key.target.position.set(0.17, 0.1, -0.17); key.castShadow = true; key.shadow.mapSize.set(4096, 4096); key.shadow.normalBias = 0.0012;
Object.assign(key.shadow.camera, { left: -0.6, right: 0.6, top: 0.6, bottom: -0.6, near: 0.2, far: 3 });
scene.add(key, key.target);

const structure = await (await fetch('/structure.json')).json() as Structure;
const model = new THREE.Group(), t0 = performance.now();
for (const f of structure.model?.files ?? []) model.add((await new GLTFLoader().loadAsync(`/models/${f}`)).scene);
const loaded = performance.now() - t0, all: THREE.Object3D[] = [];
model.traverse((o) => { all.push(o); const m = o as THREE.Mesh; if (m.isMesh) m.castShadow = m.receiveShadow = true; });
const lod = Number(new URLSearchParams(location.search).get('lod') ?? 0);
// Every part has its detail levels as children; show one, or the coarsest it has.
for (const o of all) {
  const kids = o.children.filter((c) => /__lod\d$/.test(c.userData.name ?? c.name));
  kids.forEach((c, i) => { c.visible = i === Math.min(lod, kids.length - 1); });
}
const rig = new Rig(structure), attached = rig.attachModel(model);
scene.add(rig.root);
if (attached.missing.length) console.error(`nodes missing: ${attached.missing.join(', ')}`);

const camera = new THREE.PerspectiveCamera(32, 1, 0.005, 12), controls = new OrbitControls(camera, canvas);
const size = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); };
addEventListener('resize', size); size();
const gl = ([x, y, z]: V3) => new THREE.Vector3(x / 1000, z / 1000, -y / 1000);
const draw = () => { renderer.render(scene, camera); };

/** Motor angles that go with a position, so that motor shafts, pulleys and belts agree. */
function pose(p: Pose) {
  const k = rig.kinematics, rest = k.restState(), s: any = { ...rest, ...p, motors: { ...rest.motors } };
  s.xyz = p.xyz ?? rest.xyz; s.gantry = p.gantry ?? [s.xyz[2], s.xyz[2], s.xyz[2], s.xyz[2]]; s.tap = p.tap ?? 0;
  const [dx, dy] = [s.xyz[0] - rest.xyz[0], s.xyz[1] - rest.xyz[1]];
  const by: Record<string, number> = { stepper_x: dx + dy, stepper_y: dx - dy, stepper_z: s.gantry[0] - rest.gantry[0], stepper_z1: s.gantry[1] - rest.gantry[1], stepper_z2: s.gantry[2] - rest.gantry[2], stepper_z3: s.gantry[3] - rest.gantry[3] };
  structure.motors.forEach((m, i) => { if (m.id in by) s.motors[m.id] = by[m.id] * k.motorTurnsPerMm[i] * 2 * Math.PI; });
  s.temps ??= {}; s.fanRun ??= {}; s.leds ??= {}; s.displays ??= {};
  rig.update(s, { step: 0, camera });
}
function look(v: View) {
  camera.position.copy(gl(v.eye)); controls.target.copy(gl(v.at)); camera.fov = v.fov ?? 32; camera.updateProjectionMatrix(); controls.update();
  const hide = v.hide ? new RegExp(v.hide) : null;
  for (const o of all) if (o.userData.cad_path) o.visible = !(hide && hide.test(o.userData.cad_path));
}
let still = false;
renderer.setAnimationLoop(() => { if (!still) { controls.update(); draw(); } });
Object.assign(window, { preview: {
  ready: true, rig, structure, THREE, scene, camera, model, pose, look, loaded, attached,
  async shot(p: Pose, v: View) {
    still = true; look(v); pose(p); pose(p); draw(); draw();
    await (renderer.backend as any).device?.queue.onSubmittedWorkDone(); await new Promise((r) => requestAnimationFrame(r)); draw();
    return { triangles: renderer.info.render.triangles, calls: renderer.info.render.drawCalls, cost: rig.cost };
  },
} });
pose({}); look({ eye: [640, -880, 620], at: [172, 150, 165] });
