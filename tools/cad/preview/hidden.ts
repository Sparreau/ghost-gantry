// Finds the parts of a model that can't be seen, by looking: every part is drawn in a color of its
// own, from all round the machine and from inside it, in several poses. Opened by hidden.mts.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { Structure, V3 } from '../../../web/src/rig/index.ts';

const query = new URLSearchParams(location.search), PIXEL = 0.0004, ENOUGH = 4;
/** Parts you look through. They're never hidden and hide nothing. */
const CLEAR = /clear/;
/** What comes off without taking the machine apart: panels, doors, belt covers and skirts. */
const COVERS = /^[^/]*\/(Skirt|Panels):/;

const structure = query.has('structure') ? await (await fetch('/structure.json')).json() as Structure : null;
const { scene: model } = await new GLTFLoader().loadAsync(`/models/${query.get('model')}`);
model.updateMatrixWorld(true);
const ball = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere()), SIZE = Math.min(4096, Math.max(1024, Math.ceil((2 * ball.radius) / PIXEL)));

// ---- One mesh for everything that moves together ----
interface Item { path: string; finish: string; body: string; mesh: THREE.Mesh[] }
const bodyOf = new Map<string, string>();
structure?.bodies.forEach((b) => b.nodes?.forEach((n) => bodyOf.set(n, b.id)));
const items: Item[] = [];
model.traverse((o) => {
  if (!o.userData.cad_path) return;
  let body = 'frame';
  for (let p: THREE.Object3D | null = o; p; p = p.parent) {
    const hit = [p.userData.name, p.name, p.userData.group, p.userData.cad_path].map((n) => bodyOf.get(n)).find(Boolean);
    if (hit) { body = hit; break; }
  }
  const lods = o.children.filter((c) => c.userData.lod !== undefined), pick = lods.find((c) => c.userData.lod === 1) ?? lods[0], mesh: THREE.Mesh[] = [];
  pick?.traverse((c) => { if ((c as THREE.Mesh).isMesh) mesh.push(c as THREE.Mesh); });
  items.push({ path: o.userData.cad_path, finish: o.userData.finish, body, mesh });
});

const covers = (i: Item) => COVERS.test(i.path);
// Plain WebGL: one color per part, read back, needs none of three's renderer.
const canvas = new OffscreenCanvas(SIZE, SIZE), gl = canvas.getContext('webgl2', { antialias: false })!;
const program = gl.createProgram();
for (const [type, text] of [
  [gl.VERTEX_SHADER, `#version 300 es
in vec3 position; in float id; uniform mat4 view; flat out float n; void main() { n = id; gl_Position = view * vec4(position, 1.0); }`],
  [gl.FRAGMENT_SHADER, `#version 300 es
precision highp float; flat in float n; out vec4 color; void main() { float k = floor(n + 0.5); color = vec4(mod(k, 256.0) / 255.0, floor(k / 256.0) / 255.0, 0.0, 1.0); }`],
] as [number, string][]) { const s = gl.createShader(type)!; gl.shaderSource(s, text); gl.compileShader(s); gl.attachShader(program, s); }
gl.linkProgram(program);
if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'shader');
gl.useProgram(program); gl.enable(gl.DEPTH_TEST); gl.clearColor(0, 0, 0, 0);
const toView = gl.getUniformLocation(program, 'view');

interface Batch { array: WebGLVertexArrayObject; count: number }
const bodies = new Map<string, { body: Batch; covers: Batch; at: THREE.Vector3 }>(), v = new THREE.Vector3();
function merged(list: [Item, number][]): Batch {
  const data: number[] = [];
  for (const [item, n] of list) for (const m of item.mesh) {
    const p = m.geometry.getAttribute('position'), index = m.geometry.index!;
    for (let k = 0; k < index.count; k++) { v.fromBufferAttribute(p, index.getX(k)).applyMatrix4(m.matrixWorld); data.push(v.x, v.y, v.z, n); }
  }
  const array = gl.createVertexArray()!; gl.bindVertexArray(array);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
  for (const [name, size, offset] of [['position', 3, 0], ['id', 1, 12]] as const) { const at = gl.getAttribLocation(program, name); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, size, gl.FLOAT, false, 16, offset); }
  return { array, count: data.length / 4 };
}
for (const name of new Set(items.map((i) => i.body))) {
  const mine = items.map((i, n) => [i, n + 1] as [Item, number]).filter(([i]) => i.body === name && !CLEAR.test(i.finish));
  bodies.set(name, { body: merged(mine.filter(([i]) => !covers(i))), covers: merged(mine.filter(([i]) => covers(i))), at: new THREE.Vector3() });
}

// ---- Looking ----
const pixels = new Uint8Array(SIZE * SIZE * 4);
const views: THREE.Camera[] = [];
const ways = 150;
for (let i = 0; i < ways; i++) {   // evenly spread over a sphere
  const y = 1 - (2 * i + 1) / ways, a = i * 2.399963, r = Math.sqrt(1 - y * y), d = new THREE.Vector3(r * Math.cos(a), y, r * Math.sin(a));
  const R = ball.radius, c = new THREE.OrthographicCamera(-R, R, R, -R, 0.001, 4 * R);
  c.position.copy(ball.center).addScaledVector(d, 2 * R); c.up.set(0, Math.abs(y) > 0.9 ? 0 : 1, Math.abs(y) > 0.9 ? 1 : 0); c.lookAt(ball.center); views.push(c);
}
if (structure) {   // and from points inside the build chamber, all ways
  const { min, max } = structure.build, o = structure.model?.origin ?? [0, 0, 0];
  for (const x of [0.05, 0.5, 0.95]) for (const y of [0.02, 0.5, 0.95]) for (const z of [0.12, 0.6, 1]) {
    const at = [x, y, z].map((s, k) => min[k] + (max[k] - min[k]) * s - (o as V3)[k]);
    for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0.001], [0, -1, 0.001], [0, 0, 1], [0, 0, -1]]) {
      const c = new THREE.PerspectiveCamera(90, 1, 0.005, 6); c.position.set(at[0] / 1000, at[2] / 1000, -at[1] / 1000);
      c.up.set(0, d[1] ? 0 : 1, d[1] ? 1 : 0); c.lookAt(c.position.x + d[0], c.position.y + d[1], c.position.z + d[2]); views.push(c);
    }
  }
}
/** Where each body goes for a nozzle position, relative to the drawn pose. */
const poses: V3[] = [[0, 0, 0]];
if (structure) {
  const { min, max } = structure.build, o = (structure.model?.origin ?? [0, 0, 0]) as V3;
  for (const [x, y, z] of [[0, 1, 0.3], [1, 0, 0.7], [0.5, 0.5, 1], [1, 1, 0.05]]) poses.push([x, y, z].map((s, k) => min[k] + (max[k] - min[k]) * s - o[k]) as V3);
}
function place([x, y, z]: V3) {
  for (const [name, b] of bodies) {
    const m = /^(toolhead|tap|x_carriage)/.test(name) ? [x, y, z] : name === 'x_beam' ? [0, y, z] : /gantry|carriage/.test(name) ? [0, 0, z] : [0, 0, 0];
    b.at.set(m[0] / 1000, m[2] / 1000, -m[1] / 1000);
  }
}
/** The most pixels each part gets in any view. */
function look(withCovers: boolean): Uint32Array {
  const best = new Uint32Array(items.length + 1), count = new Uint32Array(items.length + 1);
  const eye = new THREE.Matrix4(), full = new THREE.Matrix4(), move = new THREE.Matrix4();
  for (const p of poses) {
    place(p);
    for (const camera of views) {
      camera.updateMatrixWorld(); eye.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      for (const b of bodies.values()) {
        gl.uniformMatrix4fv(toView, false, full.multiplyMatrices(eye, move.makeTranslation(b.at)).elements);
        for (const batch of withCovers ? [b.body, b.covers] : [b.body]) if (batch.count) { gl.bindVertexArray(batch.array); gl.drawArrays(gl.TRIANGLES, 0, batch.count); }
      }
      gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels); count.fill(0);
      for (let i = 0; i < pixels.length; i += 4) count[pixels[i] + 256 * pixels[i + 1]]++;
      for (let n = 1; n < count.length; n++) if (count[n] > best[n]) best[n] = count[n];
    }
  }
  return best;
}
const t0 = performance.now(), shut = look(true), open = look(false);
const hidden: Record<string, string> = {}, seen = (b: Uint32Array, n: number) => b[n] >= ENOUGH;
items.forEach((i, n) => { if (!CLEAR.test(i.finish) && !seen(shut, n + 1)) hidden[i.path] = covers(i) || seen(open, n + 1) ? 'closed' : 'always'; });
Object.assign(window, { result: { hidden, parts: items.length, views: views.length * poses.length * 2, seconds: (performance.now() - t0) / 1000, mm: (2000 * ball.radius) / SIZE,
  bodies: [...bodies.keys()], covers: items.filter(covers).length } });
