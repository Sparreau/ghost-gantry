import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { bounds, box, stl, triangles } from './fixtures.ts';
import { readModel } from './model-file.ts';

const cube = triangles(box(10, 20, 30));

/** A zip of text files, some packed and some not. */
function zip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [], list: Buffer[] = [];
  let at = 0;
  Object.entries(files).forEach(([name, text], i) => {
    const raw = Buffer.from(text), data = i % 2 ? raw : deflateRawSync(raw), n = Buffer.from(name);
    const h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(i % 2 ? 0 : 8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(i % 2 ? 0 : 8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, data); list.push(c, n); at += 30 + n.length + data.length;
  });
  const dir = Buffer.concat(list), end = Buffer.alloc(22), k = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(k, 8); end.writeUInt16LE(k, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...parts, dir, end]));
}
const mesh = (soup: Float32Array) => {
  let v = '', t = '';
  for (let i = 0; i < soup.length; i += 3) v += `<vertex x="${soup[i]}" y="${soup[i + 1]}" z="${soup[i + 2]}"/>`;
  for (let i = 0; i < soup.length / 3; i += 3) t += `<triangle v1="${i}" v2="${i + 1}" v3="${i + 2}" />\n`;
  return `<mesh><vertices>${v}</vertices><triangles>${t}</triangles></mesh>`;
};
const rels = '<Relationships><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';

test('reads binary and text STL files, and says when one is damaged', async () => {
  const file = stl(cube);
  const { solids } = await readModel(new Blob([file]), 'Test cube.stl');
  assert.equal(solids[0].name, 'Test cube');
  assert.deepEqual(solids[0].soup, cube);

  const named = file.slice(0);
  new Uint8Array(named).set(new TextEncoder().encode('solid but binary'));
  assert.deepEqual((await readModel(new Blob([named]), 'a.stl')).solids[0].soup, cube);

  let text = 'solid x\n';
  for (let i = 0; i < cube.length; i += 9) {
    text += 'facet normal 0 0 0\n outer loop\n';
    for (let k = 0; k < 9; k += 3) text += `  vertex ${cube[i + k].toExponential(6)} ${cube[i + k + 1]} ${cube[i + k + 2]}\n`;
    text += ' endloop\nendfacet\n';
  }
  assert.deepEqual((await readModel(new Blob([`${text}endsolid x`]), 'a.stl')).solids[0].soup, cube);

  await assert.rejects(readModel(new Blob([file.slice(0, 300)]), 'a.stl'), /damaged or cut short/);
  await assert.rejects(readModel(new Blob([text.slice(0, 400)]), 'a.stl'), /damaged or cut short/);
  await assert.rejects(readModel(new Blob(['ISO-10303-21;']), 'part.step'), /STL or a 3MF/);
});

test('reads a 3MF: units, placements, and only what gets printed', async () => {
  const plain = zip({
    '[Content_Types].xml': '<Types/>', '_rels/.rels': rels,
    '3D/3dmodel.model': `<?xml version="1.0"?><model unit="inch"><resources><object id="1" name="A &amp; B" type="model">${mesh(cube)}</object></resources>
      <build><item objectid="1" transform="0 1 0 -1 0 0 0 0 1 5 0 0"/><item objectid="1" printable="0"/></build></model>`,
  });
  const a = await readModel(new Blob([plain]), 'thing.3mf');
  assert.deepEqual(a.solids.map((s) => s.name), ['A & B']);
  const b = bounds(a.solids[0].soup);
  // Turned a quarter: 20 x 10, moved 5 to the right, all in inches.
  [[-15, 5], [0, 10], [0, 30]].forEach(([lo, hi], k) => {
    assert.ok(Math.abs(b.lo[k] - lo * 25.4) < 1e-3 && Math.abs(b.hi[k] - hi * 25.4) < 1e-3, `${b.lo} ${b.hi}`);
  });

  // As OrcaSlicer saves it: meshes in files of their own, modifiers beside real parts.
  const orca = zip({
    '_rels/.rels': rels,
    '3D/Objects/object_1.model': `<model unit="millimeter"><resources><object id="1" type="model">${mesh(cube)}</object><object id="2" type="model">${mesh(cube)}</object><object id="3" type="model">${mesh(cube)}</object></resources></model>`,
    '3D/3dmodel.model': `<model unit="millimeter" xmlns:p="x"><resources><object id="4" type="model"><components>
      <component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
      <component p:path="/3D/Objects/object_1.model" objectid="2" transform="1 0 0 0 1 0 0 0 1 500 0 0"/>
      <component p:path="/3D/Objects/object_1.model" objectid="3" transform="1 0 0 0 1 0 0 0 1 900 0 0"/>
      </components></object></resources><build><item objectid="4" transform="1 0 0 0 1 0 0 0 1 100 100 0"/></build></model>`,
    'Metadata/model_settings.config': `<config><object id="4"><metadata key="name" value="Bracket"/>
      <part id="1" subtype="normal_part"></part><part id="2" subtype="modifier_part"></part><part id="3" subtype="negative_part"></part></object></config>`,
  });
  const o = await readModel(new Blob([orca]), 'x.3mf');
  assert.equal(o.solids.length, 1);
  assert.equal(o.solids[0].name, 'Bracket');
  assert.deepEqual(bounds(o.solids[0].soup), { lo: [100, 100, 0], hi: [110, 120, 30] });
  assert.equal(o.notes.length, 1);

  await assert.rejects(readModel(new Blob([plain.slice(0, plain.length - 40)]), 'a.3mf'), /damaged or cut short/);
  await assert.rejects(readModel(new Blob([zip({ '_rels/.rels': rels, '3D/3dmodel.model': '<model><resources/><build/></model>' })]), 'a.3mf'), /no model/);
});
