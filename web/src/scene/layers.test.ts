import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LayerCount } from './layers.ts';

/** Heights as a simulated print laid them after its print came off the bed in the fourth layer: 0.2 mm layers. */
const LOOSE = '0.153@0 0.353@92 0.553@314 0.753@536 0.660@745 0.934@766 0.421@767 0.952@768 0.389@778 0.952@779 0.853@790 1.153@833 1.353@897 1.546@975'
  .split(' ').map((s) => { const [z, first] = s.split('@').map(Number); return { z, first }; });

test('sagging lines are not layers', () => {
  const c = new LayerCount();
  assert.deepEqual(c.at(LOOSE, 2000), { n: 8, z: 1.546 });
  assert.equal(c.at(LOOSE, 780)!.n, 5);
  assert.equal(c.at(LOOSE, 834)!.n, 6);
  assert.equal(c.at(LOOSE, 1)!.n, 1);
  assert.equal(c.at(LOOSE, 0), null);
});

test('it follows a print that grows, and starts over with the next', () => {
  const c = new LayerCount(), list = LOOSE.slice(0, 3);
  assert.equal(c.at(list, 400)!.n, 3);
  list.push(...LOOSE.slice(3)); assert.equal(c.at(list, 2000)!.n, 8);
  assert.equal(c.at([{ z: 0.2, first: 0 }], 5)!.n, 1);
  assert.equal(c.at([], 5), null);
});

test('thin layers count', () => {
  const thin = Array.from({ length: 50 }, (_, i) => ({ z: 0.2 + i * 0.06, first: i * 10 }));
  assert.equal(new LayerCount().at(thin, 500)!.n, 50);
});
