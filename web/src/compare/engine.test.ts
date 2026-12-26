import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, inOneLine, type Report } from './engine.ts';
import { bounds, box, circle, print, triangles, type PrintOptions, type Ring, type Shape } from './fixtures.ts';
import { NONE } from './meter.ts';
import type { Outline } from './outlines.ts';
import { buildSurface, Finder } from './surface.ts';

const CUBE = box(20, 20, 20);

/** A plate with a slanted notch, a round and a square hole: no two ways of standing look alike. */
const BRACKET: Shape = (() => {
  const plate: Ring = [[0, 0], [60, 0], [60, 14], [44, 24], [20, 24], [20, 40], [0, 40]];
  const slot: Ring = [[6, 28], [6, 34], [12, 34], [12, 28]];
  const rings = [plate, circle(38, 11, 6, 60, true), slot];
  const narrow = [plate.map(([x, y]) => [x * 0.9 + 1, y * 0.9 + 1] as [number, number]), circle(38 * 0.9 + 1, 11 * 0.9 + 1, 6, 60, true), slot];
  return { levels: [{ z: 0, rings }, { z: 9, rings }, { z: 14, rings: narrow }] };
})();

function compare(shape: Shape, options: PrintOptions, more: { model?: Float32Array; outlines?: Outline[]; name?: string } = {}) {
  const p = print(shape, options);
  const e = new Engine();
  e.open([{ name: more.name ?? 'model', soup: more.model ?? triangles(shape) }]);
  e.outlines = more.outlines ?? [];
  e.walls.add(p.records);
  e.layers = p.layers.map((l) => l.first);
  const placed = e.align();
  const { from, marks } = e.measure();
  return { e, p, placed, from, marks, report: e.report() };
}
const near = (a: number, b: number, by: number, what = '') => assert.ok(Math.abs(a - b) <= by, `${what} ${a}, not ${b}`);
const outlineOf = (shape: Shape, at: [number, number], turn = 0, name = 'cube'): Outline => {
  const c = Math.cos((turn * Math.PI) / 180), s = Math.sin((turn * Math.PI) / 180);
  const pts = shape.levels.flatMap((l) => l.rings.flat()).map(([x, y]) => [x * c - y * s + at[0], x * s + y * c + at[1]] as [number, number]);
  return { name, polygon: pts };
};

test('a good print of a cube: everything within a few thousandths', () => {
  const { report, marks, placed, p } = compare(CUBE, { at: [150, 140] });
  assert.equal(report.wall, 1);
  assert.equal(report.top, 1);
  assert.ok(Math.abs(report.largest?.miss ?? 0) < 0.005, `${report.largest?.miss}`);
  assert.deepEqual(report.shifts, []);
  assert.deepEqual(report.notes, []);
  assert.equal(placed.how, 'beads');
  near(report.length, 100 * 80, 200, 'length');
  near(placed.pose.move[0], 150, 0.005);
  near(placed.pose.move[1], 140, 0.005);
  // Inner walls and filling carry no mark.
  const u = new Uint32Array(p.records.buffer, 0, p.count * 8);
  for (let i = 0; i < p.count; i++) assert.equal(marks[i * 2] === NONE, ![1, 10].includes(u[i * 8 + 7] >>> 24), `bead ${i}`);
  assert.match(inOneLine(report), /^100% of the outer wall is within 0\.1 mm · largest miss .* · no shifted layers\.$/);
});

test('the same cube with layer 50 shifted by 0.5 mm: found, measured and placed', () => {
  for (const outlines of [[], [outlineOf(CUBE, [150, 140])]]) {
    const { report, placed, marks, p } = compare(CUBE, { at: [150, 140], shift: (l) => (l === 49 ? [0.5, 0] : [0, 0]) }, { outlines });
    assert.equal(placed.how, outlines.length ? 'gcode' : 'beads');
    assert.equal(report.shifts.length, 1);
    const [s] = report.shifts;
    assert.deepEqual([s.from, s.to], [50, 50]);
    near(s.by[0], 0.5, 0.01, 'right');
    near(s.by[1], 0, 0.01, 'back');
    near(s.low, 10, 1e-3);
    // Half of one layer's wall is off: its left and right sides.
    near(report.wall, 0.995, 0.0005, 'share');
    near(Math.abs(report.largest!.miss), 0.5, 0.01, 'largest');
    assert.equal(report.largest!.layer, 50);
    near(Math.abs(report.largest!.at[0] - 160), 10, 1);
    // Too much on the right, too little on the left, right in front and behind.
    const first = p.layers[49].first, u = new Uint32Array(p.records.buffer);
    const wall = Array.from({ length: p.count - first }, (_, i) => first + i).filter((i) => u[i * 8 + 7] >>> 24 === 1).slice(0, 4).map((i) => marks[i * 2]);
    [0, 500, 0, -500].forEach((d, i) => near(wall[i], d, 10, `side ${i}`));
    assert.match(inOneLine(report), /99\.5% .* 0\.50 mm too (much|little), .* on layer 50 · layer 50 shifted 0\.50 mm to the right\.$/);
  }
});

test('everything above a slipped layer is one shift', () => {
  const { report } = compare(CUBE, { at: [100, 100], shift: (l) => (l >= 70 ? [-1.2, 1.2] : [0, 0]) });
  assert.equal(report.shifts.length, 1);
  assert.deepEqual([report.shifts[0].from, report.shifts[0].to], [71, 100]);
  near(report.shifts[0].size, 1.2 * Math.SQRT2, 0.03);
  assert.match(inOneLine(report), /layers 71 to 100 shifted 1\.70 mm to the back left\.$/);
});

test('finds how the model was turned and which side was down', () => {
  const soup = triangles(BRACKET);
  // The file has the part standing on another side than it was printed on.
  const lying = Float32Array.from(soup, (_, i) => { const o = i - (i % 3); return [soup[o], soup[o + 2], -soup[o + 1]][i % 3]; });
  for (const [turn, model] of [[0, soup], [90, soup], [180, soup], [37, soup], [212, lying], [0, lying]] as [number, Float32Array][]) {
    for (const longest of [Infinity, 2]) {
      const { report, placed } = compare(BRACKET, { at: [170, 150], turn, longest }, { model });
      assert.equal(report.wall, 1, `turned ${turn}: ${inOneLine(report)}`);
      assert.ok(Math.abs(report.largest!.miss) < 0.03, `turned ${turn}: largest ${report.largest!.miss} at ${report.largest!.at}`);
      assert.deepEqual(report.notes, []);
      assert.equal(placed.how, 'beads');
    }
  }
});

test('many ways to turn look alike: the holes decide', () => {
  const gear: Ring = Array.from({ length: 480 }, (_, i) => {
    const a = (i / 480) * Math.PI * 2, r = 25 + Math.sin(a * 24) * 2;
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const disc = circle(0, 0, 25, 360);
  // Off-center holes, and on one side only a pocket: no way to turn it is as good as the right one.
  const holes = [circle(15, 0, 3, 60, true), circle(-6, 11, 2, 40, true)], pocket = circle(-10, -10, 5, 60, true);
  for (const rim of [gear, disc]) {
    const shape: Shape = { levels: [{ z: 0, rings: [rim, ...holes] }, { z: 4, rings: [rim, ...holes] }, { z: 4, rings: [rim, ...holes, pocket] }, { z: 8, rings: [rim, ...holes, pocket] }] };
    const soup = triangles(shape);
    for (const turn of [13, 103.4, 288]) {
      const { report, placed } = compare(shape, { at: [150, 150], turn, longest: 1 }, { model: soup });
      assert.equal(report.wall, 1, `turned ${turn}: ${inOneLine(report)}`);
      near(Math.atan2(placed.pose.turn[3], placed.pose.turn[0]) * 180 / Math.PI, turn > 180 ? turn - 360 : turn, 0.02, 'turn');
      near(placed.pose.turn[8], 1, 1e-6, 'right side up');
    }
  }
});

test('part of a print is placed as exactly as all of it', () => {
  const p = print(CUBE, { at: [165, 165] });
  for (const part of [0.05, 0.2, 0.33, 0.7]) {
    const e = new Engine(), n = Math.floor(p.count * part);
    e.open([{ name: 'model', soup: triangles(CUBE) }]);
    e.walls.add(p.records.subarray(0, n * 8));
    e.layers = p.layers.map((l) => l.first).filter((f) => f < n);
    e.align();
    e.measure();
    assert.ok(Math.abs(e.report().largest?.miss ?? 0) < 0.003, `${part}: ${inOneLine(e.report())}`);
  }
});

test('a turn by an odd angle, with the slicer\'s outline', () => {
  for (const turn of [13.2, 88.9, 291.45]) {
    const { report, placed } = compare(BRACKET, { at: [150, 140], turn, longest: 3 }, { outlines: [outlineOf(BRACKET, [150, 140], turn, 'model')] });
    assert.equal(placed.how, 'gcode');
    assert.deepEqual(report.notes, []);
    assert.ok(Math.abs(report.largest!.miss) < 0.03, `turned ${turn}: ${inOneLine(report)}`);
  }
});

test('copies, other parts and support on the same bed', () => {
  const a = print(CUBE, { at: [50, 50] }), b = print(BRACKET, { at: [120, 60], turn: 90 }), c = print(BRACKET, { at: [200, 200] });
  const e = new Engine();
  e.open([{ name: 'Bracket_v2', soup: triangles(BRACKET) }]);
  let n = 0;
  for (const p of [a, b, c]) {
    e.walls.add(p.records);
    e.layers.push(...p.layers.map((l) => l.first + n));
    n += p.count;
  }
  let placed = e.align();
  assert.equal(placed.spots.length, 4);       // three, and all of them together
  e.measure();
  assert.equal(e.report().wall, 1);
  const only = e.report().length;

  // With the slicer's outlines each has its name, and the user can choose which copy.
  e.outlines = [outlineOf(CUBE, [50, 50]), outlineOf(BRACKET, [120, 60], 90, 'Bracket_v2.stl_id_1_copy_0'), outlineOf(BRACKET, [200, 200], 0, 'Bracket_v2.stl_id_1_copy_1')];
  placed = e.align();
  assert.match(placed.spots[placed.spot].name, /^Bracket/);
  assert.equal(placed.how, 'gcode');
  assert.deepEqual(placed.spots.map((s) => s.name).at(-1), 'Everything on the bed');
  for (const spot of [1, 2]) {
    placed = e.align(spot);
    assert.equal(placed.spot, spot);
    const { marks } = e.measure();
    assert.equal(e.report().wall, 1);
    near(e.report().length, only, only * 0.01);
    // The cube isn't part of it.
    assert.ok(marks.subarray(0, a.count * 2).every((m) => m === NONE));
  }
  e.align(0);
  e.measure();
  assert.match(e.report().notes.join(), /right file/);
});

test('wide beads, a wrong scale, and moving the model by hand', () => {
  const fat = compare(CUBE, { at: [100, 100], fatten: (l, x) => (l >= 20 && l < 30 && x > 15 ? 0.4 : 0) });
  near(fat.report.largest!.miss, 0.2, 0.01);
  assert.ok(fat.report.wall < 0.98 && fat.report.wall > 0.95, `${fat.report.wall}`);

  const big = compare(box(100.6, 80.48, 5), { at: [100, 100] }, { model: triangles(box(100, 80, 5)) });
  assert.match(big.report.notes.join(), /0\.60% larger .* 100\.60%/);
  assert.ok(big.report.wall < 0.01, `${big.report.wall}`);        // evenly off on all sides, not right on two
  big.e.move({ x: 0, y: 0, z: 0, turn: 0, scale: big.e.size });
  big.e.measure();
  assert.equal(big.e.report().wall, 1);
  assert.deepEqual(big.e.report().notes, []);

  const { e } = compare(CUBE, { at: [100, 100] });
  const placed = e.move({ x: 0.3, y: 0, z: 0, turn: 0, scale: 1 });
  assert.equal(placed.how, 'hand');
  e.measure();
  near(e.report().wall, 0.5, 0.01);
  near(e.report().shifts[0].by[0], -0.3, 0.01);
  e.move({ x: 0, y: 0, z: 0, turn: 0, scale: 1 });
  e.tip('x');
  e.measure();
  assert.equal(e.report().wall, 1);             // a cube looks the same on any side
});

test('a print in progress: compares what is there, and goes on from where it was', () => {
  const whole = print(BRACKET, { at: [120, 130] });
  const e = new Engine();
  e.open([{ name: 'model', soup: triangles(BRACKET) }]);
  const part = whole.layers[30].first + 40;
  e.layers = whole.layers.map((l) => l.first).filter((f) => f < part);
  e.walls.add(whole.records.subarray(0, part * 8));
  e.align();
  const a = e.measure();
  assert.equal(a.marks.length, part * 2);
  assert.equal(e.report().wall, 1);
  const all = a.marks;
  e.layers = whole.layers.map((l) => l.first);
  let have = part;
  const marks = new Int16Array(whole.count * 2).fill(NONE);
  marks.set(all);
  for (const to of [part + 1, part + 333, whole.count]) {
    e.walls.add(whole.records.subarray(have * 8, to * 8));
    have = to;
    const b = e.measure();
    assert.ok(b.from <= to && b.from > 0);
    marks.set(b.marks, b.from * 2);
  }
  // The last line of plastic is only measured once the next begins, so compare all but that.
  const fresh = compare(BRACKET, { at: [120, 130] });
  let off = 0;
  for (let i = 0; i < marks.length; i++) if (Math.abs(marks[i] - fresh.marks[i]) > 12) off++;
  assert.equal(off, 0);
});

test('outlines left over from another print are not believed, a real offset is reported', () => {
  const stale = compare(BRACKET, { at: [120, 130], turn: 90 }, { outlines: [outlineOf(box(90, 70, 5), [70, 120], 0, 'other')] });
  assert.equal(stale.report.wall, 1, inOneLine(stale.report));
  assert.equal(stale.placed.how, 'beads');
  // The slicer put it at 120, but everything came out 0.4 mm to the right.
  const off = compare(BRACKET, { at: [120.4, 130] }, { outlines: [outlineOf(BRACKET, [120, 130], 0, 'model')] });
  assert.equal(off.placed.how, 'gcode');
  near(off.placed.pose.move[0], 120, 0.01);
  assert.match(off.report.notes.join(), /0\.40 mm from where the slicer put it/);
  assert.equal(off.report.shifts.length, 1);
  near(off.report.shifts[0].by[0], 0.4, 0.01);
});

test('files in inches, mirrored prints, and a file with several objects', () => {
  const soup = triangles(BRACKET);
  const inch = compare(BRACKET, { at: [100, 100] }, { model: soup.map((x) => x / 25.4) });
  assert.equal(inch.report.wall, 1);
  assert.match(inch.report.notes.join(), /in inches/);
  const mirror = compare(BRACKET, { at: [100, 100] }, { model: soup.map((x, i) => (i % 3 ? x : -x)) });
  assert.equal(mirror.report.wall, 1);
  assert.match(mirror.report.notes.join(), /mirror image/);

  // A saved plate: both objects where they were printed. Then only one of them is on the bed.
  const at = (soup: Float32Array, x: number, y: number) => soup.map((v, i) => v + [x, y, 0][i % 3]);
  const plate = [{ name: 'cube', soup: at(triangles(CUBE), 60, 60) }, { name: 'bracket', soup: at(soup, 130, 90) }];
  const cube = print(CUBE, { at: [60, 60] }), bracket = print(BRACKET, { at: [130, 90] });
  for (const parts of [[cube, bracket], [bracket]]) {
    const e = new Engine();
    e.open(plate);
    for (const p of parts) e.walls.add(p.records);
    e.align();
    assert.equal(e.models[e.model].name, parts.length === 2 ? 'Everything in the file' : 'bracket');
    e.measure();
    assert.equal(e.report().wall, 1);
  }
});

test('nothing to compare: says why', () => {
  const p = print(CUBE);
  const u = new Uint32Array(p.records.buffer);
  for (let i = 0; i < p.count; i++) u[i * 8 + 7] &= 0xffffff;
  const e = new Engine();
  e.open([{ name: 'x', soup: triangles(CUBE) }]);
  e.walls.add(p.records);
  assert.throws(() => e.align(), /no outer walls/);
});

test('bounds of the made-up bracket are what the tests assume', () => {
  assert.deepEqual(bounds(triangles(BRACKET)).hi, [60, 40, 14]);
});

const show = (r: Report) => console.log('  ', inOneLine(r), r.notes.join(' '));
void show;

test('a model of overlapping bodies counts as one, as in the slicer', () => {
  // An arch: a foot, two uprights that reach into it and into the beam, and the beam.
  const brick = (x0: number, x1: number, z0: number, z1: number): Shape => {
    const ring: Ring = [[x0, 0], [x1, 0], [x1, 16], [x0, 16]];
    return { levels: [{ z: z0, rings: [ring] }, { z: z1, rings: [ring] }] };
  };
  const bricks = [brick(0, 26, 0, 2), brick(0, 6, 1, 6), brick(20, 26, 1, 6), brick(0, 36, 5, 7)].map(triangles);
  const soup = new Float32Array(bricks.reduce((n, b) => n + b.length, 0));
  bricks.reduce((o, b) => (soup.set(b, o), o + b.length), 0);
  // The same triangles in another order.
  const many = soup.length / 9;
  assert.notEqual(many % 7, 0);
  const mixed = new Float32Array(soup.length);
  for (let t = 0; t < many; t++) mixed.set(soup.subarray(((t * 7) % many) * 9, ((t * 7) % many) * 9 + 9), t * 9);

  for (const model of [soup, mixed]) {
    const s = buildSurface(model);
    assert.equal(s.parts?.length, 2);
    const f = new Finder(s);
    // Just below the beam, 0.4 mm inside the upright: the beam's hidden underside is nearer.
    near(f.beside(0.4, 8, 4.7, Infinity, [0, 0, 1], 0.02), -0.4, 1e-5, 'beside');
    assert.ok(f.nx < -0.99);
    // Inside both an upright and the beam, next to the upright's hidden side.
    near(f.beside(5.9, 0.3, 5.5, Infinity, [0, 0, 1], 0.02), -0.3, 1e-5, 'beside');
    near(f.signed(13, 8, 4), 1, 1e-5, 'under the beam');
    near(f.signed(13, 8, 2.5), 0.5, 1e-5, 'over the foot');
    near(f.signed(-1, 8, 5.5), 1, 1e-5, 'next to both');
  }
  assert.equal(buildSurface(bricks[0]).parts, null);
});

test('fat corners do not turn the model', () => {
  // As plastic too cold for its pressure advance prints: a short fat bead at the start of each side
  // and the end of it, so half the beads are a few tenths long, and all of them too wide.
  const p = print(CUBE, { at: [155, 155], walls: 1, infill: false });
  const u16 = new Uint16Array(p.records.buffer), out: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const r = Array.from(p.records.subarray(i * 8, i * 8 + 8)), bits = p.records.slice(i * 8, i * 8 + 8);
    const long = Math.hypot(r[3] - r[0], r[4] - r[1]), side = i % 4, w = u16[i * 16 + 12];
    const cuts: [number, number, number][] = side === 0 ? [[0, 0.6, 330], [0.6, long, -20]] : [[0, 0.15 + 0.2 * side, 110], [0.15 + 0.2 * side, long, 10]];
    for (const [a, b, more] of cuts) {
      const one = bits.slice();
      for (let k = 0; k < 3; k++) {
        one[k] = r[k] + ((r[k + 3] - r[k]) * a) / long;
        one[k + 3] = r[k] + ((r[k + 3] - r[k]) * b) / long;
      }
      new Uint16Array(one.buffer)[12] = w + more;
      out.push(...new Uint32Array(one.buffer));
    }
  }
  const records = new Float32Array(Uint32Array.from(out).buffer);
  assert.equal(records.length / 8, 800);
  const e = new Engine();
  e.open([{ name: 'cube', soup: triangles(CUBE) }]);
  e.walls.add(records);
  e.layers = Array.from({ length: 100 }, (_, l) => l * 8);
  const { pose } = e.align();
  near((Math.atan2(pose.turn[3], pose.turn[0]) * 180) / Math.PI, 0, 0.02, 'turned');
  near(pose.move[0], 155, 0.02, 'x');
  near(pose.move[1], 155, 0.02, 'y');
  e.measure();
  const r = e.report();
  // The seam's bead is 0.165 mm too wide on each side of its middle: 0.6 of 80 mm.
  near(r.wall, 1 - 0.6 / 78.2, 0.004, 'share within');
  assert.deepEqual(r.shifts, []);
});
