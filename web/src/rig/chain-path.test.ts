import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Curve, SpringyCable, chainPivots, foldedChain, slidingTube } from './chain-path.ts';
import { apply, rotate, unit } from './math.ts';
import { Kinematics } from './kinematics.ts';
import { voron24 } from './standin/voron24.ts';
import { catalog } from './standin/catalog.ts';
import type { V3 } from './structure.ts';

const gap = (P: Float64Array, i: number, p: V3) => Math.hypot(P[i * 3] - p[0], P[i * 3 + 1] - p[1], P[i * 3 + 2] - p[2]);

test('chains and cables keep their length and stay on both ends, everywhere the printer goes', () => {
  for (const size of [250, 300, 350] as const) {
    const S = voron24({ size }), k = new Kinematics(S), N = 400;
    for (const c of S.chains!) {
      const curve = new Curve(N), cable = new SpringyCable(c.length), offsets = Float64Array.from({ length: N }, (_, i) => (c.length * i) / (N - 1));
      let worst = 0, ends = 0, bend = Infinity, stretched = 0;
      for (const x of [0, 0.5, 1]) for (const y of [0, 0.3, 1]) for (const z of [0, 0.4, 1]) {
        const p: V3 = [x * size, y * size, z * S.build.max[2]];
        k.update({ ...k.restState(), xyz: p, gantry: [p[2], p[2], p[2], p[2]] });
        const A = k.body(c.from.body), B = k.body(c.to.body), a = apply(A, c.from.at), b = apply(B, c.to.at);
        if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > c.length) stretched++;
        if (c.kind === 'chain') foldedChain(a, b, unit(rotate(A, c.from.dir)), c.length, offsets, curve);
        else cable.solve(a, rotate(A, c.from.dir), b, rotate(B, c.to.dir), c.sag, curve);
        worst = Math.max(worst, Math.abs(curve.measure() - c.length)); ends = Math.max(ends, gap(curve.points, 0, a), gap(curve.points, N - 1, b));
        const H = curve.headings, step = c.length / (N - 1);
        for (let i = 6; i < N - 6; i += 3) {
          const t = Math.acos(Math.min(1, H[i * 3] * H[i * 3 - 9] + H[i * 3 + 1] * H[i * 3 - 8] + H[i * 3 + 2] * H[i * 3 - 7]));
          if (t > 1e-6) bend = Math.min(bend, (3 * step) / t);
        }
      }
      console.log(`  ${size} ${c.id}: length within ${worst.toFixed(2)} of ${c.length} mm, ends within ${ends.toFixed(3)} mm, tightest bend ${bend.toFixed(0)} mm`);
      assert.equal(stretched, 0, `${c.id} is too short for the machine`);
      assert.ok(worst < 0.5 && ends < 1e-6 && bend > 8, c.id);
    }
  }
});

test('a sliding tube reaches both ends without a tight bend, everywhere the real printer goes', () => {
  let found = 0;
  for (const S of catalog()) for (const c of S.chains!) if (c.kind !== 'chain' && c.bend_radius) {
    const k = new Kinematics(S), N = 1000, curve = new Curve(N), up = S.build.max[2]; let ends = 0, kink = 0, longest = 0, top = 0; found++;
    for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) for (let l = 0; l <= 12; l++) {
      const z = (up * l) / 12; k.update({ ...k.restState(), xyz: [(S.build.max[0] * i) / 6, (S.build.max[1] * j) / 6, z], gantry: [z, z, z, z] });
      const A = k.body(c.from.body), B = k.body(c.to.body), a = apply(A, c.from.at), b = apply(B, c.to.at), P = curve.points;
      const total = slidingTube(a, rotate(A, c.from.dir), b, rotate(B, c.to.dir), c.bend_radius, curve), step = total / (N - 1);
      longest = Math.max(longest, total); ends = Math.max(ends, gap(P, 0, a), gap(P, N - 1, b));
      // Each step's direction against the last one's, and at the ends against the way it should leave.
      const way = (n: number): V3 => unit([P[n * 3 + 3] - P[n * 3], P[n * 3 + 4] - P[n * 3 + 1], P[n * 3 + 5] - P[n * 3 + 2]]), angle = (u: V3, v: V3) => 2 * Math.asin(Math.min(1, Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) / 2));
      kink = Math.max(kink, angle(way(0), unit(rotate(A, c.from.dir))) / step, angle(way(N - 2), unit(rotate(B, c.to.dir)).map((v) => -v) as V3) / step);
      for (let n = 1; n < N - 1; n++) { kink = Math.max(kink, angle(way(n - 1), way(n)) / step); top = Math.max(top, P[n * 3 + 2]); }
    }
    console.log(`  ${S.printer} ${c.id}: up to ${longest.toFixed(0)} of ${c.length} mm inside, ends within ${ends.toFixed(3)} mm, tightest bend ${(1 / kink).toFixed(1)} mm, highest point ${top.toFixed(0)} mm`);
    assert.ok(longest <= c.length && ends < 0.01 && 1 / kink > c.bend_radius * 0.98 && top < c.from.at[2] + 33, c.id);
  }
  assert.ok(found);
});

test('stiff links stay a pitch apart and reach both ends, everywhere the real printer goes', () => {
  for (const S of [voron24(), ...catalog()]) {
    const k = new Kinematics(S), { min, max } = S.build;
    for (const c of S.chains!.filter((q) => q.kind === 'chain')) {
      const n = Math.round(c.length / c.pitch!), out = new Curve(n + 1);
      let gapWorst = 0, end = 0, where = '';
      for (const x of [0, 0.5, 1]) for (const y of [0, 0.3, 1]) for (const z of [0, 0.4, 1]) for (const tap of [0, 5]) {
        const p: V3 = [min[0] + x * (max[0] - min[0]), min[1] + y * (max[1] - min[1]), min[2] + z * (max[2] - min[2])];
        k.update({ ...k.restState(), xyz: [p[0], p[1], p[2] + tap], gantry: [p[2], p[2], p[2], p[2]], tap });
        const A = k.body(c.from.body), a = apply(A, c.from.at), b = apply(k.body(c.to.body), c.to.at), { miss } = chainPivots(a, b, unit(rotate(A, c.from.dir)), c.pitch!, out);
        for (let i = 0; i < n; i++) gapWorst = Math.max(gapWorst, Math.abs(Math.hypot(...[0, 1, 2].map((j) => out.points[i * 3 + 3 + j] - out.points[i * 3 + j])) - c.pitch!));
        assert.ok(gap(out.points, 0, a) < 1e-9);
        if (miss > end) { end = miss; where = `${p.map((q) => q.toFixed(0))} tap ${tap}`; }
      }
      console.log(`  ${S.printer} ${c.id}: ${n} links, pitch within ${gapWorst.toFixed(4)} mm, last pivot within ${end.toFixed(2)} mm (${where})`);
      assert.ok(gapWorst < 0.001 && end < 1, c.id);
    }
  }
});

test('a chain folds at half the speed of its moving end', () => {
  const c = new Curve(3), dir: V3 = [0, 0, 1];
  const top = (z: number) => { const r = foldedChain([0, 0, 0], [60, 0, z], dir, 500, [0, 250, 500], c); return r.runs[0]; };
  assert.ok(Math.abs(top(100) - top(0) - 50) < 1e-9);
});

test('a cable moves smoothly: 0.1 mm of travel never shifts it by more than a millimeter', () => {
  const cable = new SpringyCable(700), c = new Curve(40), before = new Float64Array(120);
  let most = 0;
  for (let i = 0; i < 3000; i++) {
    before.set(c.points);
    cable.solve([300, 400, 100], [0, 0, 1], [i * 0.1, 200, 120], [0, 0.2, 1], undefined, c);
    if (i) for (let j = 0; j < 120; j++) most = Math.max(most, Math.abs(c.points[j] - before[j]));
  }
  console.log(`  most: ${most.toFixed(3)} mm`);
  assert.ok(most < 1);
});
