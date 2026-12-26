// The line types are listed for the live connection, the bead renderer and the contract. They must agree.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BEAD_KINDS } from '../src/live/protocol.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the bead renderer has the same line types', () => {
  const list = /BEAD_KINDS = \[([^\]]*)\]/.exec(read('../src/beads/index.ts'));
  assert.ok(list, 'BEAD_KINDS is not in web/src/beads/index.ts');
  assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map((m) => m[1]), [...BEAD_KINDS]);
});

test('the contract has the same line types', () => {
  const text = read('../../docs/architecture.md').replace(/\s+/g, ' ');
  const list = /`kind`: (0 unknown.*?)\. `x y z`/.exec(text);
  assert.ok(list, 'the list of kinds is not in docs/architecture.md');
  assert.deepEqual(list[1].split(', '), BEAD_KINDS.map((name, i) => `${i} ${name}`));
});
