import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine } from './engine.ts';
import { circle, print, triangles, type Ring } from './fixtures.ts';

test('1.5 million beads take seconds, off the page\'s thread', () => {
  // A tall gear with round holes: many short outer wall beads, the hard case.
  const gear: Ring = Array.from({ length: 900 }, (_, i) => {
    const a = (i / 900) * Math.PI * 2, r = 50 + Math.sin(a * 24) * 3;
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const rings = [gear, circle(0, 0, 12, 200, true), circle(30, 0, 6, 100, true), circle(-30, 0, 6, 100, true)];
  const shape = { levels: [{ z: 0, rings }, { z: 60, rings }] };
  const p = print(shape, { at: [150, 150], turn: 13, longest: 1.1, shift: (l) => (l === 200 ? [0.3, 0] : [0, 0]) });
  assert.ok(p.count > 1_500_000, `${p.count}`);
  const e = new Engine(), took: string[] = [];
  let t = performance.now();
  const began = t;
  const lap = (what: string) => { const n = performance.now(); took.push(`${what} ${Math.round(n - t)}`); t = n; };
  e.open([{ name: 'gear', soup: triangles(shape) }]);
  for (let i = 0; i < p.count; i += 1 << 17) e.walls.add(p.records.subarray(i * 8, Math.min(p.count, i + (1 << 17)) * 8));
  e.layers = p.layers.map((l) => l.first);
  lap('taking them in');
  e.align();
  lap('lining up');
  e.measure();
  lap(`measuring ${e.walls.count}`);
  const r = e.report();
  lap('report');
  const all = performance.now() - began;
  console.log(`  ${p.count} beads in ${Math.round(all)} ms: ${took.join(', ')}`);
  assert.ok(r.wall > 0.997 && r.wall < 1 && r.shifts.length === 1 && r.shifts[0].from === 201);
  assert.ok(all < 12_000, `${all} ms`);
});
