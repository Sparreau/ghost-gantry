import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PRINTERS } from './printers.ts';
import { offMiddle } from './views.ts';

test('a printer that is off shows the spools it starts with', () => {
  for (const p of PRINTERS.filter((p) => p.changer)) {
    const text = readFileSync(new URL(`../../../printers/${p.id}/machine.toml`, import.meta.url), 'utf8');
    const spools = text.split(/^\[\[spools\]\]/m).slice(1).map((s) => /^color = "(#[0-9a-f]{6})"/m.exec(s)?.[1]);
    assert.ok(spools.length); assert.deepEqual(p.spools, spools);
  }
});

test('the camera places move along with a printer of another size', () => {
  const corners = (name: string) => JSON.parse(readFileSync(new URL(`../../../catalog/${name}/structure.json`, import.meta.url), 'utf8')).corners;
  assert.deepEqual(offMiddle(corners('voron24-330')).map((mm) => Math.round(mm) + 0), [0, 0, 0]);
  assert.deepEqual(offMiddle(corners('voron24-350')).map((mm) => Math.round(mm) + 0), [10, 10, 0]);
});
