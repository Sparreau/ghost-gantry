import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PRINTERS, findPrinters } from './printers.ts';
import { offMiddle } from './views.ts';

test('the page finds the printers where its server says they are', async (t) => {
  const listed = [{ id: 'my-voron', structure: 'voron24-300', ports: { simd: 1, moonraker: 2, mainsail: 3 }, look: { main: '#000000', accent: '#ffffff', frame: 'black' } }];
  t.mock.method(globalThis, 'fetch', async (url: string) => { assert.equal(url, '/printers.json'); return Response.json(listed); });
  await findPrinters();
  const { ports, ...rest } = listed[0];
  assert.deepEqual(PRINTERS, [{ ...rest, state: 'ws://127.0.0.1:1/state', mainsail: 'http://127.0.0.1:3', moonraker: '/moonraker/my-voron' }]);
});

test('the camera places move along with a printer of another size', () => {
  const corners = (name: string) => JSON.parse(readFileSync(new URL(`../../../catalog/${name}/structure.json`, import.meta.url), 'utf8')).corners;
  assert.deepEqual(offMiddle(corners('voron24-330')).map((mm) => Math.round(mm) + 0), [0, 0, 0]);
  assert.deepEqual(offMiddle(corners('voron24-350')).map((mm) => Math.round(mm) + 0), [10, 10, 0]);
});
