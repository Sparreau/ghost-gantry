// Checks the line types of a print's beads against its G-code, in another way than simd finds them:
//
//   node tests/line_types.mts ws://127.0.0.1:28200/state print.gcode
//
// Asks a running simulator for every bead on the plate, then looks up each one by its place alone:
// which layer it's at, and which line there it lies on. Unlike simd, it doesn't care about the order
// or how much plastic was laid. Beads that two types claim about equally are counted apart. Infill
// that turns round on top of a wall counts as wall here, so this finds more wrong than there is:
// `line_types_test.rs` knows which move laid each bead. Only reads. Ends with 1 if more than 1% of
// the length is wrong.
import { readFileSync } from 'node:fs';
import { BEAD_BYTES, BEAD_HEADER_BYTES, BEAD_KINDS, readBead, type Bead } from '../web/src/live/protocol.ts';

const NAMES: [RegExp, number][] = [
  [/overhang/, 11], [/^(top|ironing)/, 10], [/bridge/, 6], [/support/, 5], [/skirt|brim/, 7], [/custom|tower/, 8],
  [/sparse|^internal infill/, 4], [/solid|bottom|gap/, 3], [/outer|external|thin/, 1], [/inner|perimeter/, 2],
];
const NEAR = 0.2, SURE = 0.1, CELL = 5; // mm
type Line = { x0: number; y0: number; x1: number; y1: number; kind: number };
type Layer = { z: number; cells: Map<string, Line[]> };

function readGcode(text: string): Layer[] {
  const layers = new Map<number, Layer>();
  let [x, y, z, kind] = [NaN, NaN, NaN, 0];
  for (const row of text.split('\n')) {
    const type = /^;\s*(?:TYPE|FEATURE):\s*(.+?)\s*$/.exec(row);
    if (type) kind = NAMES.find(([r]) => r.test(type[1].toLowerCase()))?.[1] ?? 0;
    if (!/^G[01]\s/.test(row)) continue;
    const word = (w: string) => { const m = new RegExp(`\\s${w}(-?[\\d.]+)`).exec(row.split(';')[0]); return m ? Number(m[1]) : undefined; };
    const [x1, y1, e] = [word('X') ?? x, word('Y') ?? y, word('E') ?? 0];
    z = word('Z') ?? z;
    if (e > 0 && (x1 !== x || y1 !== y)) {
      const key = Math.round(z * 1000);
      const layer = layers.get(key) ?? { z, cells: new Map() };
      layers.set(key, layer);
      const steps = Math.ceil(Math.hypot(x1 - x, y1 - y) / (CELL / 2)), seen = new Set<string>();
      for (let i = 0; i <= steps; i++) seen.add(cell(x + (x1 - x) * i / steps, y + (y1 - y) * i / steps));
      for (const c of seen) layer.cells.set(c, [...(layer.cells.get(c) ?? []), { x0: x, y0: y, x1, y1, kind }]);
    }
    [x, y] = [x1, y1];
  }
  return [...layers.values()].sort((a, b) => a.z - b.z);
}
const cell = (x: number, y: number) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;

/** Distance to the nearest line of each type that runs the same way as the bead. */
function around(layer: Layer, b: Bead, x: number, y: number): Map<number, number> {
  const found = new Map<number, number>(), [bx, by] = [b.x1 - b.x0, b.y1 - b.y0], bead = Math.hypot(bx, by);
  for (const dx of [-NEAR, NEAR]) for (const dy of [-NEAR, NEAR]) for (const l of layer.cells.get(cell(x + dx, y + dy)) ?? []) {
    const [lx, ly] = [l.x1 - l.x0, l.y1 - l.y0], long = Math.hypot(lx, ly);
    const at = Math.min(1, Math.max(0, ((x - l.x0) * lx + (y - l.y0) * ly) / (long * long)));
    const d = Math.hypot(x - l.x0 - lx * at, y - l.y0 - ly * at);
    if (d > NEAR || (bead > 0.5 && long > 0.5 && Math.abs(bx * ly - by * lx) / (bead * long) > 0.4)) continue;
    found.set(l.kind, Math.min(d, found.get(l.kind) ?? Infinity));
  }
  return found;
}

function beads(url: string): Promise<Bead[]> {
  return new Promise((done, failed) => {
    const socket = new WebSocket(url), all: Bead[] = [];
    let count = -1;
    socket.binaryType = 'arraybuffer';
    socket.onerror = () => failed(new Error(`can't connect to ${url}`));
    socket.onmessage = ({ data }) => {
      if (typeof data === 'string') {
        const m = JSON.parse(data);
        if (m.type === 'hello') { count = m.beads.count; socket.send(JSON.stringify({ beads_from: 0, plate: m.beads.plate })); }
      } else {
        for (let at = BEAD_HEADER_BYTES; at < data.byteLength; at += BEAD_BYTES) all.push(readBead(new DataView(data), at));
      }
      if (count >= 0 && all.length >= count) { socket.close(); done(all); }
    };
  });
}

const [url, file] = process.argv.slice(2);
if (!file) { console.error('usage: node tests/line_types.mts ws://127.0.0.1:28200/state print.gcode'); process.exit(2); }
const layers = readGcode(readFileSync(file, 'utf8')), all = await beads(url);
const length = (b: Bead) => Math.hypot(b.x1 - b.x0, b.y1 - b.y0, b.z1 - b.z0);

// How much higher the beads are than the file says: the bed isn't flat, and Klipper follows it.
// The first layer shows it, around every place.
const spots = new Map<string, number[]>(), spot = (x: number, y: number) => `${Math.floor(x / 40)},${Math.floor(y / 40)}`;
for (const b of all) {
  const [x, y] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2], lift = b.z0 - layers[0].z;
  if (Math.abs(lift) < 0.3 && b.kind !== 9 && around(layers[0], b, x, y).size) spots.set(spot(x, y), [...(spots.get(spot(x, y)) ?? []), lift]);
}
const low = (v: number[], part: number) => v.sort((a, b) => a - b)[Math.floor(v.length * part)];
// Later layers can cover the same lines, higher up: so the lowest beads count
const lifts = new Map([...spots].map(([k, v]) => [k, low(v, 0.1)])), usual = low([...lifts.values()], 0.5);

const total = { beads: 0, mm: 0 }, wrong = new Map<string, { n: number; mm: number }>(), kinds = new Map<string, number>();
const apart = { 'strings and blobs': 0, 'on no line of the file': 0, 'claimed by two types': 0 }, nowhere = new Map<string, number>();
let wrongMm = 0, wrongBeads = 0;
for (const b of all) {
  const name = BEAD_KINDS[b.kind], mm = length(b);
  if (b.kind === 9 || mm === 0) { apart['strings and blobs']++; continue; }
  const votes = new Map<number, number>(), n = Math.max(1, Math.ceil(mm));
  let unsure = 0;
  for (let i = 0; i < n; i++) {
    const f = (i + 0.5) / n, x = b.x0 + (b.x1 - b.x0) * f, y = b.y0 + (b.y1 - b.y0) * f;
    const z = b.z0 + (b.z1 - b.z0) * f - (lifts.get(spot(x, y)) ?? usual);
    const layer = layers.reduce((a, l) => (Math.abs(l.z - z) < Math.abs(a.z - z) ? l : a));
    if (Math.abs(layer.z - z) > 0.08) continue;
    const near = [...around(layer, b, x, y)].sort((p, q) => p[1] - q[1]);
    if (!near.length) continue;
    if (near.length > 1 && near[1][1] - near[0][1] < SURE) unsure++;
    votes.set(near[0][0], (votes.get(near[0][0]) ?? 0) + 1);
  }
  const best = [...votes].sort((p, q) => q[1] - p[1])[0];
  if (!best || best[1] * 2 < n) { apart['on no line of the file']++; nowhere.set(name, (nowhere.get(name) ?? 0) + 1); continue; }
  if (unsure * 2 > n) { apart['claimed by two types']++; continue; }
  total.beads++; total.mm += mm; kinds.set(name, (kinds.get(name) ?? 0) + 1);
  if (best[0] !== b.kind) {
    const key = `${BEAD_KINDS[best[0]]} shown as ${name}`, w = wrong.get(key) ?? { n: 0, mm: 0 };
    wrong.set(key, { n: w.n + 1, mm: w.mm + mm }); wrongBeads++; wrongMm += mm;
  }
}
const list = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
const share = (a: number, b: number) => `${(100 * a / Math.max(b, 1e-9)).toFixed(3)}%`;
console.log(`${all.length} beads on the plate; ${total.beads} compared, ${(total.mm / 1000).toFixed(1)} m`);
console.log(`by type: ${list(kinds)}`);
console.log(`wrong: ${wrongBeads} beads (${share(wrongBeads, total.beads)}), ${wrongMm.toFixed(1)} mm (${share(wrongMm, total.mm)})`);
for (const [k, w] of wrong) console.log(`  ${k}: ${w.n} beads, ${w.mm.toFixed(1)} mm`);
console.log(`not compared: ${Object.entries(apart).map(([k, n]) => `${n} ${k}`).join(', ')}`);
console.log(`on no line of the file, by type: ${list(nowhere)}`);
process.exit(total.beads > 0 && wrongMm < 0.01 * total.mm ? 0 : 1);
