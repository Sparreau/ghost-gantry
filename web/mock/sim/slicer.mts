// Just enough of a slicer for a believable print: a twisting five-lobed vase with walls, solid
// layers and sparse fill, plus a skirt and a purge line.
import type { Move } from './planner.mts';

type P2 = [number, number];
export interface Slicing { center: P2; layerHeight: number; height: number; width: number; speed: number }
export const SLICING: Slicing = { center: [175, 175], layerHeight: 0.2, height: 60, width: 0.45, speed: 1 };
const FILAMENT = (Math.PI * 1.75 ** 2) / 4;
const RETRACT = 0.5;

const area = (w: number, h: number) => (w - h) * h + (Math.PI * h * h) / 4;
export const feed = (length: number, w: number, h: number) => (area(w, h) * length) / FILAMENT;

/** Outline of the vase at a height, moved in by `inset`. */
export function outline(z: number, inset: number, s: Slicing, points = 200): P2[] {
  const flare = 34 + 5 * Math.sin((z / s.height) * Math.PI * 1.15 + 0.35), twist = (z / s.height) * 1.1;
  const r = (a: number) => flare + 4.2 * Math.cos(5 * (a - twist));
  const dr = (a: number) => -21 * Math.sin(5 * (a - twist));
  const out: P2[] = [];
  for (let i = 0; i < points; i++) {
    const a = (i / points) * 2 * Math.PI, R = r(a), D = dr(a);
    // Outward normal of a polar curve.
    const nx = R * Math.cos(a) + D * Math.sin(a), ny = R * Math.sin(a) - D * Math.cos(a), n = Math.hypot(nx, ny);
    out.push([s.center[0] + R * Math.cos(a) - (nx / n) * inset, s.center[1] + R * Math.sin(a) - (ny / n) * inset]);
  }
  return out;
}

/** Straight lines across a polygon at an angle, `gap` apart, in back-and-forth order. */
function hatch(poly: P2[], angle: number, gap: number, phase: number): [P2, P2][] {
  const c = Math.cos(angle), s = Math.sin(angle);
  const turned = poly.map(([x, y]): P2 => [x * c + y * s, -x * s + y * c]);
  const ys = turned.map((p) => p[1]);
  const lines: [P2, P2][] = [];
  let flip = false;
  for (let y = Math.ceil((Math.min(...ys) - phase) / gap) * gap + phase; y < Math.max(...ys); y += gap) {
    const xs: number[] = [];
    for (let i = 0; i < turned.length; i++) {
      const [x0, y0] = turned[i], [x1, y1] = turned[(i + 1) % turned.length];
      if (y0 > y !== y1 > y) xs.push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
    }
    xs.sort((a, b) => a - b);
    const row: [P2, P2][] = [];
    for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > 0.6) row.push([[xs[i], y], [xs[i + 1], y]]);
    if (flip) row.reverse();
    for (const [a, b] of row) lines.push(flip ? [b, a] : [a, b]);
    flip = !flip;
  }
  const back = ([x, y]: P2): P2 => [x * c - y * s, x * s + y * c];
  return lines.map(([a, b]) => [back(a), back(b)]);
}

export const layers = (s: Slicing) => Math.round(s.height / s.layerHeight);

export function purgeLine(): Move[] {
  const bead = { kind: 8, width: 0.9, height: 0.3 };
  const z = 0.3, x = 12;
  return [
    { to: [x, 40, 5], speed: 300 }, { to: [x, 40, z], speed: 15 },
    { to: [x, 190, z], speed: 25, e: feed(150, 0.9, 0.3), bead }, { to: [x + 0.9, 190, z], speed: 25 },
    { to: [x + 0.9, 40, z], speed: 25, e: feed(150, 0.9, 0.3), bead },
    { to: [x + 0.9, 40, z], speed: 40, e: -RETRACT }, { to: [x + 0.9, 40, 1.5], speed: 15 },
  ];
}

export function layer(n: number, s: Slicing, from: P2): Move[] {
  const h = s.layerHeight, z = (n + 1) * h, w = s.width, first = n === 0, total = layers(s);
  const v = (mm: number) => (first ? 50 : mm) * s.speed, a = first ? 1000 : undefined;
  const out: Move[] = [];
  let at = from, primed = false;
  const go = (p: P2) => {
    const far = Math.hypot(p[0] - at[0], p[1] - at[1]);
    if (far < 1e-6) return;
    const pull = primed && far > 2;
    if (pull) out.push({ to: [at[0], at[1], z], speed: 40, e: -RETRACT, accel: 2000 });
    out.push({ to: [p[0], p[1], z], speed: 300 * s.speed });
    if (pull || !primed) out.push({ to: [p[0], p[1], z], speed: 40, e: RETRACT, accel: 2000 });
    primed = true; at = p;
  };
  const lay = (p: P2, kind: number, speed: number, width = w) => {
    const far = Math.hypot(p[0] - at[0], p[1] - at[1]);
    if (far < 1e-6) return;
    out.push({ to: [p[0], p[1], z], speed, accel: a, e: feed(far, width, h), bead: { kind, width, height: h } });
    at = p;
  };
  const loop = (poly: P2[], kind: number, speed: number, seam = 0) => {
    const k = Math.floor(seam) % poly.length;
    go(poly[k]);
    for (let i = 1; i <= poly.length; i++) lay(poly[(k + i) % poly.length], kind, speed);
  };
  if (first) for (const d of [4.5, 4.05]) loop(outline(0, -d, s, 120), 7, v(50));
  const seam = 150 + n * 0.2;
  loop(outline(z, w * 2.35, s), 2, v(250), seam);
  loop(outline(z, w * 1.42, s), 2, v(250), seam);
  loop(outline(z, w / 2, s), 1, v(180), seam);
  const inside = outline(z, w * 2.9, s);
  const solid = n < 4 || n >= total - 5;
  const lines = hatch(inside, (n % 2 ? 1 : -1) * (Math.PI / 4), solid ? w * 0.97 : 5.2, 0);
  for (const [p, q] of lines) { go(p); lay(q, solid ? 3 : 4, v(solid ? 250 : 300)); }
  if (primed) out.push({ to: [at[0], at[1], z], speed: 40, e: -RETRACT, accel: 2000 });
  return out;
}
