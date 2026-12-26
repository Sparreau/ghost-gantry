// Reads STL and 3MF files. Everything stays on this PC: a File in, triangles out.

export interface Solid {
  name: string;
  /** Nine numbers a triangle, mm. */
  soup: Float32Array;
}

export interface ModelFile {
  solids: Solid[];
  /** What the user should know about how the file was read. */
  notes: string[];
}

export async function readModel(file: Blob, name: string): Promise<ModelFile> {
  const bytes = await file.arrayBuffer();
  const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  const stem = name.replace(/\.[^.]*$/, '');
  if (head[0] === 0x50 && head[1] === 0x4b) return read3mf(bytes, stem);
  if (/\.(step|stp|obj|gcode|gco|g)$/i.test(name)) throw new Error('Please choose an STL or a 3MF file.');
  return { solids: [{ name: stem, soup: readStl(bytes) }], notes: [] };
}

export function readStl(bytes: ArrayBuffer): Float32Array {
  const size = bytes.byteLength;
  const v = new DataView(bytes);
  const n = size >= 84 ? v.getUint32(80, true) : 0;
  // The length settles it: some binary files start with the word "solid" too.
  if (size >= 84 && n > 0 && size >= 84 + n * 50 && (size - 84 - n * 50 < 50 || !startsSolid(bytes))) {
    const out = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) {
      const o = 84 + i * 50 + 12;
      for (let k = 0; k < 9; k++) out[i * 9 + k] = v.getFloat32(o + k * 4, true);
    }
    return out;
  }
  if (!startsSolid(bytes)) throw new Error('This STL file is damaged or cut short.');
  const text = new TextDecoder().decode(bytes);
  const out: number[] = [];
  const number = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
  for (let m = number.exec(text); m; m = number.exec(text)) out.push(+m[1], +m[2], +m[3]);
  // Without its last line, triangles may be missing.
  if (!/endsolid/i.test(text.slice(-1000)) || !out.length || out.length % 9 || out.some((x) => !Number.isFinite(x))) throw new Error('This STL file is damaged or cut short.');
  return Float32Array.from(out);
}

const startsSolid = (bytes: ArrayBuffer) =>
  new TextDecoder('latin1').decode(new Uint8Array(bytes, 0, Math.min(80, bytes.byteLength))).trimStart().toLowerCase().startsWith('solid');

// --- 3MF: a zip of XML files --------------------------------------------------------------------

/** 3 x 4, as 3MF writes it: a point times the matrix, rows one after another. */
type Matrix = number[];
const SAME: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

const readMatrix = (s: string | undefined): Matrix => {
  if (!s) return SAME;
  const m = s.trim().split(/\s+/).map(Number);
  if (m.length !== 12 || m.some((x) => !Number.isFinite(x))) throw new Error('This 3MF file has a placement that makes no sense.');
  return m;
};

/** First `a`, then `b`. */
const then = (a: Matrix, b: Matrix): Matrix => {
  const out: Matrix = [];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 3; c++) {
      out.push(a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0));
    }
  }
  return out;
};

interface Part { object: string; path: string; matrix: Matrix }
interface Thing { name: string; vertices: number[]; triangles: number[]; parts: Part[]; type: string }
interface Item { object: string; path: string; matrix: Matrix; printable: boolean }

const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

async function read3mf(bytes: ArrayBuffer, stem: string): Promise<ModelFile> {
  const files = unzip(bytes);
  const text = async (path: string) => {
    const f = files.get(path.replace(/^\//, '').toLowerCase());
    return f ? new TextDecoder().decode(await f()) : null;
  };
  // The main model's place is written in _rels/.rels; everyone uses 3D/3dmodel.model.
  const rels = (await text('_rels/.rels')) ?? '';
  const main = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => attributes(m[0]))
    .find((a) => a.Type?.endsWith('/3dmodel'))?.Target ?? '3D/3dmodel.model';

  const models = new Map<string, { things: Map<string, Thing>; items: Item[]; unit: number }>();
  const open = async (path: string) => {
    const key = path.replace(/^\//, '').toLowerCase();
    if (!models.has(key)) {
      const xml = await text(key);
      if (xml === null) throw new Error('This 3MF file is missing a part of its model.');
      models.set(key, readXml(xml, key));
    }
    return models.get(key)!;
  };

  // OrcaSlicer and Bambu Studio keep modifiers, support blockers and cut-outs as parts of an object.
  const other = new Map<string, string>();
  const settings = await text('Metadata/model_settings.config');
  let cuts = 0;
  for (const m of settings?.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g) ?? []) {
    const id = attributes(m[1]).id;
    for (const p of m[2].matchAll(/<part\b([^>]*)>/g)) {
      const a = attributes(p[1]);
      if (a.subtype && a.subtype !== 'normal_part') other.set(`${id}/${a.id}`, a.subtype);
    }
  }
  const names = new Map<string, string>();
  for (const m of settings?.matchAll(/<object\b([^>]*)>\s*<metadata\b([^>]*)>/g) ?? []) {
    const a = attributes(m[2]);
    if (a.key === 'name' && a.value) names.set(attributes(m[1]).id, a.value);
  }

  const top = await open(main);
  const gather = async (path: string, id: string, matrix: Matrix, root: string, out: Float32Array[], depth: number) => {
    const thing = (await open(path)).things.get(id);
    if (!thing) throw new Error('This 3MF file refers to an object it does not have.');
    if (thing.type !== 'model' && thing.type !== 'solidsupport' && thing.type !== '') return;
    if (depth > 12) throw new Error('This 3MF file refers to itself.');
    if (thing.triangles.length) {
      const soup = new Float32Array(thing.triangles.length * 3);
      const V = thing.vertices;
      thing.triangles.forEach((v, i) => {
        const x = V[v * 3], y = V[v * 3 + 1], z = V[v * 3 + 2];
        for (let c = 0; c < 3; c++) soup[i * 3 + c] = x * matrix[c] + y * matrix[3 + c] + z * matrix[6 + c] + matrix[9 + c];
      });
      out.push(soup);
    }
    for (const p of thing.parts) {
      const kind = depth === 0 ? other.get(`${root}/${p.object}`) : undefined;
      if (kind === 'negative_part') cuts++;
      if (kind) continue;
      await gather(p.path, p.object, then(p.matrix, matrix), root, out, depth + 1);
    }
  };

  const solids: Solid[] = [];
  const items = top.items.length ? top.items
    : [...top.things.keys()].map((object) => ({ object, path: main, matrix: SAME, printable: true }));
  for (const item of items) {
    if (!item.printable) continue;
    const pieces: Float32Array[] = [];
    await gather(item.path, item.object, item.matrix, item.object, pieces, 0);
    if (!pieces.length) continue;
    const soup = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of pieces) { soup.set(p, at); at += p.length; }
    if (top.unit !== 1) for (let i = 0; i < soup.length; i++) soup[i] *= top.unit;
    const name = names.get(item.object) ?? top.things.get(item.object)?.name;
    solids.push({ name: name || (items.length > 1 ? `${stem} ${solids.length + 1}` : stem), soup });
  }
  if (!solids.length) throw new Error('This 3MF file has no model in it. It may hold only sliced G-code.');
  const notes = cuts ? ['This file cuts away parts of the model with another shape. Those cuts are not compared.'] : [];
  return { solids, notes };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1]] = (m[2] ?? m[3]).replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, e: string) =>
      e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e] ?? all);
  }
  return out;
}

/** Reads the few tags that matter. A real XML reader isn't available in a worker. */
function readXml(xml: string, path: string) {
  const things = new Map<string, Thing>();
  const items: Item[] = [];
  let unit = 1;
  let now: Thing | null = null;
  const link = (a: Record<string, string>): Part => ({
    object: a.objectid,
    path: Object.entries(a).find(([k]) => /(^|:)path$/.test(k))?.[1] ?? path,
    matrix: readMatrix(a.transform),
  });
  const tag = /<(\/?)(?:[\w-]+:)?(model|object|vertex|triangle|component|item)\b([^>]*)>/g;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    const [, close, what, rest] = m;
    if (close) {
      if (what === 'object') now = null;
      continue;
    }
    if (what === 'vertex') {
      const a = attributes(rest);
      now?.vertices.push(+a.x, +a.y, +a.z);
    } else if (what === 'triangle') {
      const a = attributes(rest);
      now?.triangles.push(+a.v1, +a.v2, +a.v3);
    } else if (what === 'object') {
      const a = attributes(rest);
      now = { name: a.name ?? '', vertices: [], triangles: [], parts: [], type: a.type ?? '' };
      things.set(a.id, now);
      if (rest.endsWith('/')) now = null;
    } else if (what === 'component') {
      now?.parts.push(link(attributes(rest)));
    } else if (what === 'item') {
      const a = attributes(rest);
      items.push({ ...link(a), printable: a.printable !== '0' });
    } else {
      unit = UNITS[attributes(rest).unit ?? 'millimeter'] ?? 1;
    }
  }
  for (const t of things.values()) {
    const n = t.vertices.length / 3;
    if (t.vertices.some((x) => !Number.isFinite(x)) || t.triangles.some((v) => !(v >= 0 && v < n))) throw new Error('This 3MF file is damaged.');
  }
  return { things, items, unit };
}

/** The files in a zip, by lower-case path. Each is unpacked when asked for. */
function unzip(bytes: ArrayBuffer): Map<string, () => Promise<Uint8Array<ArrayBuffer>>> {
  const v = new DataView(bytes);
  const broken = () => new Error('This 3MF file is damaged or cut short.');
  let end = bytes.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw broken();
  const many = v.getUint16(end + 10, true);
  let o = v.getUint32(end + 16, true);
  const files = new Map<string, () => Promise<Uint8Array<ArrayBuffer>>>();
  for (let i = 0; i < many; i++) {
    if (o + 46 > bytes.byteLength || v.getUint32(o, true) !== 0x02014b50) throw broken();
    const how = v.getUint16(o + 10, true);
    const packed = v.getUint32(o + 20, true);
    const nameSize = v.getUint16(o + 28, true);
    const at = v.getUint32(o + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(bytes, o + 46, nameSize));
    files.set(name.replace(/\\/g, '/').toLowerCase(), async () => {
      if (at + 30 > bytes.byteLength) throw broken();
      const from = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
      if (from + packed > bytes.byteLength) throw broken();
      const data = new Uint8Array(bytes, from, packed);
      if (how === 0) return data;
      if (how !== 8) throw new Error('This 3MF file is packed in a way this page cannot read.');
      const out = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(out).arrayBuffer().catch(() => { throw broken(); }));
    });
    o += 46 + nameSize + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
  }
  return files;
}
