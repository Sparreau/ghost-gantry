// Shapes for wheels the CAD doesn't supply: GT2 pulleys and idlers, flanged bearings, gears.
// Every wheel is built about its own Z axis, with a groove (or tooth) centered on +X.
import * as THREE from 'three/webgpu';
import { GT2, type Wheel } from '../structure.ts';
import { MeshBuilder, type Point2 } from './mesh-builder.ts';

export interface WheelShape {
  /** What turns. */
  spin: { geometry: THREE.BufferGeometry; finish: 'steel' | 'aluminum' | 'brass' | 'shield' }[];
  /** What stays put, such as a bearing's inner ring. */
  still: { geometry: THREE.BufferGeometry; finish: 'steel' | 'aluminum' | 'brass' | 'shield' }[];
  /** Repeats a turn, for blur: tooth count, or 0 if it looks the same at any angle. */
  symmetry: number;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Outline of a GT2 pulley: round, with grooves cut to take the belt's teeth. */
export function gt2Outline(teeth: number): { outline: Point2[]; outside: number; root: number; mean: number } {
  const pitchR = (teeth * GT2.pitch) / (2 * Math.PI), outside = pitchR - GT2.pitch_line, root = outside - GT2.tooth_height;
  // Half a groove, from its middle: mm along the surface, and depth from 0 to 1.
  const half: Point2[] = [[0, 1], [0.3, 1], [0.44, 0.9], [0.53, 0.68], [0.58, 0.4], [0.63, 0.14], [0.7, 0.02], [0.78, 0]];
  const outline: Point2[] = [];
  for (let i = 0; i < teeth; i++) {
    const at = (i * 2 * Math.PI) / teeth;
    for (const [s, d] of [...half.slice(1).reverse().map(([a, b]): Point2 => [-a, b]), ...half]) {
      const a = at + s / pitchR, r = outside - d * GT2.tooth_height;
      outline.push([r * Math.cos(a), r * Math.sin(a)]);
    }
  }
  return { outline, outside, root, mean: outside - GT2.tooth_height * 0.55 };
}

/** Outline of a spur gear with a tooth on +X. */
export function gearOutline(teeth: number, pitchR: number, internal = false): { outline: Point2[]; tip: number; root: number; mean: number } {
  const module = (2 * pitchR) / teeth, tip = pitchR + module * (internal ? -1 : 1), root = pitchR + 1.2 * module * (internal ? 1 : -1);
  const step = (2 * Math.PI) / teeth, outline: Point2[] = [];
  // Flanks bulge a little, as involutes do.
  const flank = (t: number) => 0.27 - 0.17 * t - 0.05 * t * t;
  for (let i = 0; i < teeth; i++) {
    const ring: Point2[] = [];
    for (let k = 0; k <= 5; k++) ring.push([-flank(k / 5) * 1.0, k / 5]);
    for (let k = 5; k >= 0; k--) ring.push([flank(k / 5) * 1.0, k / 5]);
    for (const [w, h] of ring) { const a = (i + w) * step, r = root + (tip - root) * h; outline.push([r * Math.cos(a), r * Math.sin(a)]); }
  }
  return { outline, tip, root, mean: (tip + root) / 2 };
}

export function wheelShape(w: Wheel): WheelShape {
  const h = w.width / 2, bore = (w.bore ?? 5) / 2;
  if (w.kind === 'bearing') {
    // Two flanged bearings back to back, flanges outside; or one plain one.
    const r = w.radius!, f = w.flange ?? r, edge = 0.25, t = 1, wall = r * 0.8, inner = Math.min(bore + 1, r * 0.55);
    const ring = new MeshBuilder().lathe((f === r ? [
      [wall, h], [r - edge, h], [r, h - edge], [r, -h + edge], [r - edge, -h], [wall, -h], [wall, -h + 0.3], [wall, h - 0.3], [wall, h],
    ] : [
      [wall, h], [f - edge, h], [f, h - edge], [f, h - t], [r, h - t], [r, 0.12], [r - 0.12, 0], [r, -0.12],
      [r, -h + t], [f, -h + t], [f, -h + edge], [f - edge, -h], [wall, -h], [wall, -h + 0.3], [wall, h - 0.3], [wall, h],
    ]).reverse() as Point2[], 64).build();
    const cover = new MeshBuilder().lathe([[inner, h - 0.22], [wall, h - 0.22]].reverse() as Point2[], 48).lathe([[inner, -h + 0.22], [wall, -h + 0.22]] as Point2[], 48).build();
    const core = new MeshBuilder().lathe([[bore, h], [inner, h], [inner, -h], [bore, -h], [bore, h]].reverse() as Point2[], 40).build();
    return { spin: [{ geometry: ring, finish: 'steel' }, { geometry: cover, finish: 'shield' }], still: [{ geometry: core, finish: 'steel' }], symmetry: 0 };
  }
  if (w.kind === 'gear') {
    const pitchR = w.radius ?? (w.teeth! * 0.5) / 2, g = gearOutline(w.teeth!, pitchR, w.internal);
    const hole = w.internal ? pitchR * 1.12 : bore;
    const body = new MeshBuilder().toothed(g.outline, -h, h, hole, g.mean, w.internal ? -1 : 1);
    if (!w.internal) body.lathe([[bore, -h], [bore, h]], 24); else body.lathe([[hole, h], [hole, -h]], 64);
    return { spin: [{ geometry: body.build(), finish: w.teeth! < 15 ? 'brass' : 'steel' }], still: [], symmetry: w.teeth! };
  }
  const g = gt2Outline(w.teeth!), f = w.flange ?? g.outside + 1.2, t = 1, edge = 0.2;
  const b = new MeshBuilder().toothed(g.outline, -h, h, bore, g.mean);
  // Flanges, and the hub with its set screws on a driven pulley.
  const lip: Point2[] = [[bore, h], [g.root - 0.4, h], [f - 0.35, h + 0.05], [f, h + 0.3], [f, h + t - edge], [f - edge, h + t], [bore, h + t]];
  b.lathe([...lip].reverse(), 56); b.lathe(lip.map(([r, z]): Point2 => [r, -z]), 56);
  if (w.kind === 'pulley') {
    const hub = Math.min(f, w.teeth! > 40 ? 8 : 8), top = h + t + 6.5;
    b.lathe([[bore, top], [hub - 0.4, top], [hub, top - 0.4], [hub, h + t]].reverse() as Point2[], 48);
    b.lathe([[bore, h + t], [bore, top]], 24);
  }
  return { spin: [{ geometry: b.build(), finish: 'aluminum' }], still: [], symmetry: w.teeth! };
}

/**
 * Works out which way round a CAD wheel's teeth are: the direction, in the wheel's own frame, of
 * the middle of a groove. Compares where metal is and isn't around the rim.
 */
export function groovePhase(points: Float32Array | number[], teeth: number): number {
  let far = 0;
  for (let i = 0; i < points.length; i += 3) far = Math.max(far, Math.hypot(points[i], points[i + 1]));
  // Flanges reach further than teeth, so look at the band where the tooth depth is.
  const pitchR = (teeth * GT2.pitch) / (2 * Math.PI), lo = pitchR - GT2.pitch_line - GT2.tooth_height - 0.1, hi = pitchR - GT2.pitch_line + 0.05;
  let c = 0, s = 0;
  for (let i = 0; i < points.length; i += 3) {
    const r = Math.hypot(points[i], points[i + 1]);
    if (r < lo || r > hi || far < lo) continue;
    const a = Math.atan2(points[i + 1], points[i]) * teeth, weight = (hi + lo) / 2 - r; // deep counts for, high against
    c += weight * Math.cos(a); s += weight * Math.sin(a);
  }
  return Math.atan2(s, c) / teeth;
}

/** Adds the blurred shape to a CAD wheel: everything on the toothed rim moves to its average
 * radius. `points` and `normals` are in the wheel's frame; returns morph targets in that frame. */
export function rimBlur(points: Float32Array, normals: Float32Array, teeth: number): { position: Float32Array; normal: Float32Array } {
  const pitchR = (teeth * GT2.pitch) / (2 * Math.PI), outside = pitchR - GT2.pitch_line, root = outside - GT2.tooth_height, mean = outside - GT2.tooth_height * 0.55;
  const position = points.slice(), normal = normals.slice();
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i], y = points[i + 1], r = Math.hypot(x, y);
    if (r < root - 0.15 || r > outside + 0.1) continue;
    position[i] = (x / r) * mean; position[i + 1] = (y / r) * mean;
    if (Math.abs(normals[i + 2]) < 0.5) { normal[i] = x / r; normal[i + 1] = y / r; normal[i + 2] = 0; }
  }
  return { position, normal };
}
export { smooth };
