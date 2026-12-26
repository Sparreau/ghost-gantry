import assert from 'node:assert/strict';
import { test } from 'node:test';
import { box, circle, triangles, type Shape } from './fixtures.ts';
import { buildSurface, Finder } from './surface.ts';

/** Distance to every triangle in turn, the slow and obvious way. */
function slow(soup: Float32Array, p: number[]): number {
  let best = Infinity;
  for (let t = 0; t < soup.length; t += 9) {
    // Many points on the triangle, then closer and closer around the best one.
    let v = 1 / 3, w = 1 / 3, step = 0.5;
    const at = (a: number, b: number) => Math.hypot(...[0, 1, 2].map((k) => soup[t + k] + (soup[t + 3 + k] - soup[t + k]) * a + (soup[t + 6 + k] - soup[t + k]) * b - p[k]));
    let d = at(v, w);
    while (step > 1e-7) {
      let moved = false;
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, -1], [-1, 1]]) {
        const x = v + a * step, y = w + b * step;
        if (x < 0 || y < 0 || x + y > 1) continue;
        const e = at(x, y);
        if (e < d - 1e-12) { d = e; v = x; w = y; moved = true; }
      }
      if (!moved) step /= 2;
    }
    best = Math.min(best, d);
  }
  return best;
}

const cup: Shape = {
  levels: [
    { z: 0, rings: [circle(0, 0, 20, 48), circle(6, 2, 8, 48, true)] },
    { z: 25, rings: [circle(0, 0, 30, 48), circle(6, 2, 5, 48, true)] },
  ],
};

test('distances to a box are right, inside and out, at faces, edges and corners', () => {
  const f = new Finder(buildSurface(triangles(box(20, 30, 10))));
  const cases: [number[], number][] = [
    [[10, 15, 12], 2], [[10, 15, 9], -1], [[-3, 15, 5], 3], [[1, 15, 5], -1], [[10, 30.5, 5], 0.5],
    [[23, 34, 5], 5], [[-1, -2, 12], 3], [[19.9, 29.8, 5], -0.1], [[10, 15, 0], 0],
  ];
  for (const [p, d] of cases) assert.ok(Math.abs(f.signed(p[0], p[1], p[2]) - d) < 1e-5, `${p}: ${f.signed(p[0], p[1], p[2])}, not ${d}`);
  assert.ok(Number.isNaN(f.signed(0, 0, 100, 5)));
  assert.equal(f.signed(10, 15, 12, 2.5), 2);
});

test('the quick search agrees with the slow one, and knows inside from outside', () => {
  const soup = triangles(cup);
  const f = new Finder(buildSurface(soup));
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 300; i++) {
    const p = [random() * 80 - 40, random() * 80 - 40, random() * 40 - 8];
    const d = f.signed(p[0], p[1], p[2]);
    assert.ok(Math.abs(Math.abs(d) - slow(soup, p)) < 2e-3, `${p}: ${d}, not ${slow(soup, p)}`);
    const h = p[2] / 25, r = Math.hypot(p[0], p[1]), q = Math.hypot(p[0] - 6, p[1] - 2);
    const edge = Math.min(Math.abs(r - (20 + 10 * h)), Math.abs(q - (8 - 3 * h)));
    if (edge > 0.2) assert.equal(d < 0, h > 0 && h < 1 && r < 20 + 10 * h && q > 8 - 3 * h, `${p}`);
  }
});

test('a model that is inside out is turned right side out, and slivers are dropped', () => {
  const soup = triangles(box(10, 10, 10));
  const bad = new Float32Array(soup.length + 9);
  for (let t = 0; t < soup.length; t += 9) {
    bad.set(soup.subarray(t, t + 3), t);
    bad.set(soup.subarray(t + 6, t + 9), t + 3);
    bad.set(soup.subarray(t + 3, t + 6), t + 6);
  }
  const s = buildSurface(bad);
  assert.equal(s.tris.length, soup.length);
  assert.ok(new Finder(s).signed(5, 5, 9) < 0);
  assert.throws(() => buildSurface(new Float32Array(9)), /no surface/);
});

test('a large model is sorted and searched quickly', () => {
  const rings = 400, around = 1000;
  const soup = triangles({ levels: Array.from({ length: rings + 1 }, (_, i) => ({ z: i * 0.2, rings: [circle(0, 0, 40 + 5 * Math.sin(i / 30), around)] })).slice(0, rings + 1) });
  const t0 = performance.now();
  const s = buildSurface(soup);
  const t1 = performance.now();
  const f = new Finder(s);
  const n = 200_000;
  let missed = 0;
  for (let i = 0; i < n; i++) {
    const a = i / 50, z = (i / n) * 79 + 0.5, r = 40 + 5 * Math.sin(z / 6) + 0.2 * Math.sin(i);
    if (!(Math.abs(f.signed(r * Math.cos(a), r * Math.sin(a), z, 0.5)) < 0.3)) missed++;
  }
  const t2 = performance.now();
  console.log(`  ${soup.length / 9} triangles sorted in ${(t1 - t0).toFixed(0)} ms, ${((t2 - t1) / n * 1000).toFixed(2)} µs a search`);
  assert.equal(missed, 0);
  assert.ok(t1 - t0 < 6000 && (t2 - t1) / n < 0.05);
});
