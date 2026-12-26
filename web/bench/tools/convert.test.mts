// node --test tools/convert.test.mts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GcodeToBeads, KIND, kindOf } from '../src/gcode-to-beads.ts';

interface Bead { a: number[]; b: number[]; w: number; h: number; temp: number; tool: number; kind: number }
function convert(text: string, chunk = 1 << 20, batch = 7): { beads: Bead[]; c: GcodeToBeads } {
  const beads: Bead[] = [];
  const c = new GcodeToBeads((bytes) => {
    const copy = bytes.slice();
    const v = new DataView(copy.buffer);
    for (let o = 0; o < copy.length; o += 32) {
      const f = (k: number) => Math.round(v.getFloat32(o + k * 4, true) * 1e4) / 1e4;
      beads.push({
        a: [f(0), f(1), f(2)], b: [f(3), f(4), f(5)], w: v.getUint16(o + 24, true), h: v.getUint16(o + 26, true),
        temp: v.getUint16(o + 28, true), tool: v.getUint8(o + 30), kind: v.getUint8(o + 31),
      });
    }
  }, { batch });
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += chunk) c.push(bytes.subarray(i, i + chunk));
  c.finish();
  return { beads, c };
}

const PART = `M83
M104 S245.5
G1 Z.2 F900
;TYPE:Outer wall
;WIDTH:0.42
;HEIGHT:0.2
G1 X10 Y10
G1 X20 Y10 E.5 ; to the right
G1 X20 Y20 E.5
G1 E-.8
G1 X30 Y30
G1 E.8
T3
;TYPE:Sparse infill
;WIDTH:0.5
G1 X40 Y30 E1
`;

test('reads moves, sizes, temperature, tool and kind', () => {
  const { beads } = convert(PART);
  assert.equal(beads.length, 3);
  assert.deepEqual(beads[0], { a: [10, 10, 0.2], b: [20, 10, 0.2], w: 420, h: 200, temp: 2455, tool: 0, kind: KIND.outerWall });
  assert.deepEqual(beads[1].b, [20, 20, 0.2]);
  assert.deepEqual(beads[2], { a: [30, 30, 0.2], b: [40, 30, 0.2], w: 500, h: 200, temp: 2455, tool: 3, kind: KIND.sparse });
});

test('gives the same beads however the file is cut up', () => {
  const whole = convert(PART).beads;
  for (const chunk of [1, 2, 3, 13, 64]) assert.deepEqual(convert(PART, chunk).beads, whole, `chunks of ${chunk}`);
});

test('absolute E, G92 and relative moves', () => {
  const { beads } = convert('M82\nG92 E0\nG1 X10 E1\nG1 X20 E1\nG1 X30 E2\nG92 E0\nG1 X40 E1\nG91\nG1 X5 E2\n');
  assert.deepEqual(beads.map((b) => [b.a[0], b.b[0]]), [[0, 10], [20, 30], [30, 40], [40, 45]]);
});

test('an arc ends where it should and stays on its circle', () => {
  const { beads, c } = convert('M83\nG1 X10 Y0\nG3 X0 Y10 I-10 J0 E3\nG2 X10 Y0 I0 J-10 E3\n');
  assert.equal(c.ignoredArcs, 0);
  assert.deepEqual(beads.at(-1)!.b.slice(0, 2), [10, 0]);
  for (const b of beads) {
    assert.ok(Math.abs(Math.hypot(b.b[0], b.b[1]) - 10) < 1e-3);
    const mid = Math.hypot((b.a[0] + b.b[0]) / 2, (b.a[1] + b.b[1]) / 2);
    assert.ok(mid > 10 - 0.0051 && mid <= 10.001);
  }
  assert.ok(beads.every((b, i) => i === 0 || b.a.every((v, k) => Math.abs(v - beads[i - 1].b[k]) < 1e-3)));
});

test('width comes from the flow when the slicer wrote none', () => {
  // 0.4 mm² of plastic a millimeter at 0.2 mm high would be over 2 mm wide: held to 3 nozzles.
  const area = 0.42 * 0.2 - 0.2 * 0.2 * (1 - Math.PI / 4);
  const e = (area * 10) / ((Math.PI * 1.75 ** 2) / 4);
  assert.ok(Math.abs(convert(`M83\nG1 X10 E${e.toFixed(5)}\n`).beads[0].w - 420) <= 1);
  assert.equal(convert('M83\nG1 X10 E20\n').beads[0].w, 1200);
});

test('slicer names map to kinds', () => {
  const cases: [string, number][] = [
    ['Outer wall', 1], ['External perimeter', 1], ['Overhang wall', 11], ['Overhang perimeter', 11], ['Inner wall', 2], ['Perimeter', 2],
    ['Internal solid infill', 3], ['Top surface', 10], ['Top solid infill', 10], ['Ironing', 10], ['Bottom surface', 3], ['Sparse infill', 4],
    ['Internal infill', 4], ['Support', 5], ['Support interface', 5], ['Bridge', 6], ['Internal Bridge', 6],
    ['Skirt', 7], ['Brim', 7], ['Prime tower', 8], ['Something new', 0],
  ];
  for (const [name, kind] of cases) assert.equal(kindOf(name), kind, name);
});
