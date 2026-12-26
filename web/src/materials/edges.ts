// Real edges are never perfectly sharp: a nozzle leaves a corner round, and a machined or molded
// part has a small break. The CAD has none of that, and razor edges are the quickest way to spot
// computer graphics.
//
// This finds every sharp edge of a mesh and gives the triangles beside it, or touching one of its
// ends, the distance to it and the direction of the surface on its other side. The materials then
// bend their normal over the last fraction of a millimeter. Distance to a line is linear across a
// flat triangle, so three numbers at the corners describe it exactly, in the live view and in photo
// mode alike, without adding shape.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import { traceEdges, type EdgeJob, type EdgeResult, type PartData } from './edge-math';

const { Fn, float, vec3, floor, abs, max, normalize, uv, uniform, select } = T;

/** Radius of a broken edge, mm. */
export const edgeRadius = { printed: uniform(0.28), solid: uniform(0.13) };

const unpackNormal = Fn(([packed]: any[]) => {
  const k = floor(packed.add(0.5));
  const a = floor(k.div(1024));
  const u = a.div(1023).mul(2).sub(1).toVar(), v = k.sub(a.mul(1024)).div(1023).mul(2).sub(1).toVar();
  const z = float(1).sub(abs(u)).sub(abs(v)).toVar();
  const t = max(z.negate(), 0);
  return normalize(vec3(u.add(select(u.greaterThanEqual(0), t.negate(), t)), v.add(select(v.greaterThanEqual(0), t.negate(), t)), z));
});

/** How far the surface leans toward its neighbors here: add it to the normal and normalize. */
export const edgeLean = Fn(([radius]: any[]) => {
  const n = T.attribute('color', 'vec4');
  const w = (d: any) => { const k = float(1).sub(d.div(radius)).clamp(0, 1).toVar(); return k.mul(k.mul(0.35).add(0.65)); };
  const d0 = uv(0).x, d1 = uv(0).y, d2 = uv(1).x;
  return unpackNormal(n.x).mul(w(d0)).add(unpackNormal(n.y).mul(w(d1))).add(unpackNormal(n.z).mul(w(d2)));
});

export type { PartData };

/** Shapes being worked on: the empty geometry handed out, and what to fill it with. */
let queue: { out: THREE.BufferGeometry; job: EdgeJob }[] = [];

/** Hands out a geometry that `edgesDone` fills in: see `traceEdges` for what its corners carry. */
export function describeEdges(geo: THREE.BufferGeometry, data: PartData, edges = true): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  queue.push({ out, job: { position: geo.attributes.position.array as Float32Array, normal: geo.attributes.normal.array as Float32Array, index: (geo.index?.array ?? null) as Uint32Array | null, data, edges } });
  return out;
}

function fill(out: THREE.BufferGeometry, r: EdgeResult) {
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2], ['uv1', 2], ['color', 4]] as const) out.setAttribute(name, new THREE.BufferAttribute(r[name], size));
  out.setIndex(new THREE.BufferAttribute(r.index, 1));
}

/** Works through everything `describeEdges` promised, on several processor cores. */
export async function edgesDone() {
  const jobs = queue; queue = [];
  // The far shapes need next to nothing. The largest go first, so no core is left with one at the end.
  for (const j of jobs) if (!j.job.edges) fill(j.out, traceEdges(j.job));
  const hard = jobs.filter((j) => j.job.edges).sort((a, b) => a.job.position.length - b.job.position.length);
  const workers = Array.from({ length: Math.min(6, Math.max(1, navigator.hardwareConcurrency - 2), hard.length) }, () => new Worker(new URL('./edge-worker.ts', import.meta.url), { type: 'module' }));
  try {
    await Promise.all(workers.map((w) => new Promise<void>((done, fail) => {
      const next = () => { const j = hard.pop(); if (!j) return done(); w.onmessage = ({ data }) => { fill(j.out, data.done); next(); }; w.postMessage({ job: j.job }, [...new Set([j.job.position.buffer, j.job.normal.buffer])] as ArrayBuffer[]); };
      w.onerror = (e) => fail(new Error(e.message || 'a worker failed')); next();
    })));
  } finally { for (const w of workers) w.terminate(); }
}
