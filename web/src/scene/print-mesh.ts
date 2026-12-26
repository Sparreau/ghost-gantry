// The printed object as ordinary triangles, for photo mode. The live view draws beads in a way a
// path tracer can't follow, so this builds each bead that can be seen: outer walls, solid surfaces,
// the first layer and the newest layers. Hidden infill and inner walls are left out.
import * as THREE from 'three/webgpu';
import { solidData } from '../materials/library';

/** Bead kinds, from docs/architecture.md. */
const INNER = 2, SOLID = 3, SPARSE = 4, TOP = 10;

/** A bead's cross-section, round from the bottom: which side of its center line, then out and up from that
 * side's own center, in half heights. The second of each pair is the upper half alone. */
type Outline = (readonly [side: number, out: number, up: number])[];
const outline = (...degrees: number[]): Outline => [1, -1].flatMap((side) => (side > 0 ? degrees : [...degrees].reverse()).map((d) => [side, Math.cos((d * Math.PI) / 180), Math.sin((d * Math.PI) / 180)] as const));
const FINE = [outline(-90, -45, 0, 45, 90), outline(0, 45, 90)], PLAIN = [outline(-90, 0, 90), outline(0, 90)];
/** For beads narrower than a pixel. A flat top still needs its flat middle. */
const TINY = [[[0, 0, -1], [1, 1, 0], [0, 0, 1], [-1, 1, 0]] as Outline, PLAIN[1]];

/**
 * `records`: 32-byte bead records as floats. `count`: how many to include. `colors`: red, green and blue
 * from 0 to 1, linear, one for each number `pick` gives. The result is in meters, in the printer's axes (Z up),
 * in pieces of about `per` beads, which photo mode can get ready side by side. `seen` is where the picture
 * is taken from, in the same axes in mm, and how many pixels a mm covers from 1 mm away: beads that look
 * small get fewer sides, as a long print would take 16 million triangles.
 */
export function beadMeshes(records: Float32Array, count: number, colors: number[][], pick: (tool: number, kind: number, celsius: number) => number, seen?: { from: THREE.Vector3; pixels: number }, per = 60_000): THREE.BufferGeometry[] {
  const looks = colors.map((c) => solidData({ color: [c[0], c[1], c[2]], roughness: 0.4, depth: 0.1 }));
  const { a } = looks[0] ?? { a: 0 }, plain = looks[0]?.b ?? 0;
  const h16 = new Uint16Array(records.buffer, records.byteOffset, records.length * 2);
  const kindOf = (i: number) => h16[i * 16 + 15] >> 8;
  const top = records[(count - 1) * 8 + 5], newest = top - 0.65, first = records[2] + 0.05;
  /** 0: skip, 1: whole bead, 2: upper half. */
  const need = (i: number) => {
    const z = records[i * 8 + 2], k = kindOf(i);
    if (k !== INNER && k !== SPARSE && k !== SOLID && k !== TOP) return 1;
    return z > newest || z < first ? 1 : k === SOLID || k === TOP ? 2 : 0;
  };
  const joined = (i: number, j: number) => {
    const p = i * 8 + 3, q = j * 8;
    return Math.abs(records[p] - records[q]) + Math.abs(records[p + 1] - records[q + 1]) + Math.abs(records[p + 2] - records[q + 2]) < 1e-3;
  };

  const shape = (i: number, n: number) => {
    const o = i * 8, tall = seen ? ((h16[i * 16 + 13] / 1000) * seen.pixels) / Math.hypot(records[o] - seen.from.x, records[o + 1] - seen.from.y, records[o + 2] - seen.from.z) : Infinity;
    return (tall > 2.5 ? FINE : tall > 0.9 ? PLAIN : TINY)[n - 1];
  };
  const pieces: THREE.BufferGeometry[] = [];
  for (let from = 0; from < count; from += per) {
    const to = Math.min(from + per, count);
    let rings = 0, quads = 0;
    for (let i = from; i < to; i++) { const n = need(i); if (!n) continue; const k = shape(i, n).length; rings += k * 2; quads += n === 1 ? k : k - 1; }
    if (!rings) continue;
    const paint = new Float32Array(rings);
    const P = new Float32Array(rings * 3), N = new Float32Array(rings * 3), I = new Uint32Array(quads * 6);
    let v = 0, w = 0;

    /** Direction of a bead on the bed, or null if it goes nowhere. */
    const dir = (i: number, out: number[]) => {
      const x = records[i * 8 + 3] - records[i * 8], y = records[i * 8 + 4] - records[i * 8 + 1], l = Math.hypot(x, y);
      if (l < 1e-5) return false;
      out[0] = x / l; out[1] = y / l; return true;
    };
    const own = [0, 0], near = [0, 0];
    const ring = (x: number, y: number, z: number, sx: number, sy: number, stretch: number, wide: number, tall: number, nx: number, ny: number, around: Outline) => {
      const r = tall / 2, flat = Math.max(wide / 2 - r, 0);
      for (const [side, c, s] of around) {
        const d = side * (flat + r * c) * stretch;
        P[v * 3] = (x + sx * d) / 1000; P[v * 3 + 1] = (y + sy * d) / 1000; P[v * 3 + 2] = (z - r + r * s) / 1000;
        N[v * 3] = nx * side * c; N[v * 3 + 1] = ny * side * c; N[v * 3 + 2] = s;
        v++;
      }
    };

    for (let i = from; i < to; i++) {
      const n = need(i); if (!n) continue;
      const around = shape(i, n), k = around.length;
      const wide = h16[i * 16 + 12] / 1000, tall = h16[i * 16 + 13] / 1000;
      const begin = v;
      if (!dir(i, own)) { own[0] = 1; own[1] = 0; }
      for (const end of [0, 1]) {
        const o = i * 8 + end * 3; let x = records[o], y = records[o + 1]; const z = records[o + 2];
        // Where beads meet, both turn halfway, so the corner closes.
        const j = end ? i + 1 : i - 1;
        let sx = -own[1], sy = own[0], stretch = 1;
        if (j >= 0 && j < count && (end ? joined(i, j) : joined(j, i)) && dir(j, near)) {
          const mx = -(own[1] + near[1]), my = own[0] + near[0], l = Math.hypot(mx, my);
          if (l > 0.7) { sx = mx / l; sy = my / l; stretch = Math.min(1.35, 2 / l); }
        } else { x += own[0] * (end ? 1 : -1) * tall * 0.35; y += own[1] * (end ? 1 : -1) * tall * 0.35; }
        ring(x, y, z, sx, sy, stretch, wide, tall, sx, sy, around);
      }
      paint.fill(looks[pick(h16[i * 16 + 15] & 255, kindOf(i), h16[i * 16 + 14] / 10)]?.b ?? plain, begin, v);
      const sides = n === 1 ? k : k - 1;
      for (let s = 0; s < sides; s++) {
        const p = begin + s, q = begin + ((s + 1) % k);
        I[w++] = p; I[w++] = q; I[w++] = p + k; I[w++] = q; I[w++] = q + k; I[w++] = p + k;
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(P, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
    const U = new Float32Array(rings * 2).fill(1000), V = new Float32Array(rings * 2), C = new Float32Array(rings * 4);
    for (let i = 0; i < rings; i++) { V[i * 2] = 1000; V[i * 2 + 1] = a; C[i * 4 + 3] = paint[i]; }
    g.setAttribute('uv', new THREE.BufferAttribute(U, 2));
    g.setAttribute('uv1', new THREE.BufferAttribute(V, 2));
    g.setAttribute('color', new THREE.BufferAttribute(C, 4));
    g.setIndex(new THREE.BufferAttribute(I, 1));
    pieces.push(g);
  }
  return pieces;
}
