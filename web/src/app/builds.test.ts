// What the Parts panel lists, from the catalog's own answers for the simulated voron-24.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { Builds } from './builds.ts';

const SAMPLES = new URL('../../../tools/catalog/samples/', import.meta.url), CATALOG = new URL('../../../catalog/', import.meta.url);
/** Answers the page's requests from the samples, as the server does from local/catalog/. */
async function load(printer: string) {
  const files = readdirSync(SAMPLES).filter((f) => f.startsWith(`${printer}-`)), was = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const name = decodeURIComponent(String(url).split('/').pop()!);
    return new Response(name ? readFileSync(new URL(`${printer}-${name}`, SAMPLES)) : JSON.stringify(files.map((f) => f.slice(printer.length + 1))));
  }) as typeof fetch;
  try { return (await Builds.load(printer))!; } finally { globalThis.fetch = was; }
}

test('every kind of part starts with the printer\'s own, and each choice is there once', async () => {
  const b = await load('voron-24'), kinds = b.kinds;
  assert.deepEqual(kinds.map((k) => k.kind), ['toolhead', 'extruder', 'hotend mount', 'front idlers', 'carriage', 'cutter']);
  for (const { kind, options } of kinds) {
    assert.equal(options[0].id, 'real', kind); assert.ok(options.length > 1, kind);
    assert.equal(new Set(options.map((o) => o.name)).size, options.length, kind);
  }
  assert.equal(kinds.at(-1)!.options[0].name, 'None');
  assert.deepEqual([...new Set(kinds.flatMap((k) => k.options.map((o) => o.id)))].sort(), b.all.map((r) => r.build.id).sort());
});

test('every swap has a model to draw, a verdict, and says what comes with it', async () => {
  const b = await load('voron-24');
  for (const r of b.trials) {
    const m = b.model(r.build.id, 'voron24-350');
    assert.ok(m && existsSync(new URL(`${m.structure}/structure.json`, CATALOG)), r.build.id);
    assert.ok(r.verdict.buildable && r.verdict.text, r.build.id);
    const kinds = r.build.swap!.map((s) => s.kind);
    assert.equal(new Set(kinds).size, kinds.length, `${r.build.id} names a kind twice`);
  }
  assert.deepEqual(b.model('real', 'voron24-350'), { structure: 'voron24-350' });
  assert.equal(b.model('nothing-like-it', 'voron24-350'), null);
});

test('the simulator\'s list of changed parts leads back to the build', async () => {
  const b = await load('voron-24'), own = new Map(b.real.parts.map((p) => [p.id, p.part]));
  for (const r of b.trials) {
    const now = new Map(r.parts.map((p) => [p.id, p.part]));
    const changed = Object.fromEntries([...new Set([...own.keys(), ...now.keys()])].filter((id) => own.get(id) !== now.get(id)).map((id) => [id, now.get(id) ?? null]));
    assert.equal(b.match(changed), r.build.id);
  }
  assert.equal(b.match({}), 'real');
  assert.equal(b.match({ hotend: 'nothing-like-it' }), null);
});
