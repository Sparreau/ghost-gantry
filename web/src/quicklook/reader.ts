// Fetches a quick look in parts: the list of what there is, a header, then stretches of the arrays.
import { BEAD_BYTES } from '../live/protocol.ts';
import { BEFORE, COLUMNS, COLUMN_NAMES, Unreadable, checkHeader, headerLength, type ArrayPlace, type ColumnName, type QuickHeader, type QuickIndex } from './format.ts';

/** The file was made again while it was being read. Start over. */
export class Replaced extends Error {}

/** Enough for the header of a print with 1,000 layers. */
const FIRST = 1 << 16;

export class Reader {
  private readonly folder: string;
  private readonly signal: AbortSignal;
  /** Which version of the finished file is being read. */
  private tag: string | null = null;
  /** Bytes fetched so far. */
  bytes = 0;

  /** `folder`: the printer's own, such as /local/quicklook/voron-24. */
  constructor(folder: string, signal: AbortSignal) { this.folder = folder; this.signal = signal; }

  private address(path: string): string { return `${this.folder}/${path.split('/').map(encodeURIComponent).join('/')}`; }

  /** Null if it isn't there. */
  private async json<T>(path: string): Promise<T | null> {
    const r = await fetch(this.address(path), { signal: this.signal, cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${path}: the page\u2019s server answered ${r.status}`);
    return await r.json() as T;
  }

  index(): Promise<QuickIndex | null> { return this.json<QuickIndex>('index.json'); }

  /** Bytes `from` up to `to` of a file, not including `to`. Fewer if it ends before that and `short`. */
  private async part(path: string, from: number, to: number, short = false): Promise<{ data: ArrayBuffer; tag: string | null }> {
    if (to <= from) return { data: new ArrayBuffer(0), tag: this.tag };
    const r = await fetch(this.address(path), { signal: this.signal, cache: 'no-store', headers: { Range: `bytes=${from}-${to - 1}` } });
    if (r.status === 404 || r.status === 416) { void r.body?.cancel(); throw new Replaced(`${path} is gone or shorter than it was`); }
    if (r.status !== 206) { void r.body?.cancel(); throw r.ok ? new Unreadable('The page\u2019s server can\u2019t send parts of a file.') : new Error(`${path}: the page\u2019s server answered ${r.status}`); }
    const data = await r.arrayBuffer();
    if (data.byteLength !== to - from && !(short && data.byteLength < to - from)) throw new Replaced(`${path}: ${data.byteLength} bytes came instead of ${to - from}`);
    this.bytes += data.byteLength;
    return { data, tag: r.headers.get('ETag') };
  }

  /** A finished file's header. Everything read after this is from that same version of the file. */
  async header(file: string): Promise<QuickHeader> {
    this.tag = null;
    const first = await this.part(file, 0, FIRST, true), end = BEFORE + headerLength(first.data);
    if (end > 1 << 26) throw new Unreadable('The quick look can\u2019t be read: its header is damaged.');
    const rest = end > first.data.byteLength ? await this.part(file, first.data.byteLength, end) : null;
    if (rest && rest.tag !== first.tag) throw new Replaced(`${file} was made again`);
    this.tag = first.tag;
    const text = new Uint8Array(end - BEFORE), had = Math.min(end, first.data.byteLength);
    text.set(new Uint8Array(first.data, BEFORE, had - BEFORE)); if (rest) text.set(new Uint8Array(rest.data), had - BEFORE);
    let h: QuickHeader; try { h = JSON.parse(new TextDecoder().decode(text)); } catch { throw new Unreadable('The quick look can\u2019t be read: its header is damaged.'); }
    return checkHeader(h);
  }

  /** The header so far of one that's being made, or null if it isn't there: not begun yet, or done. */
  async progress(name: string): Promise<QuickHeader | null> {
    const h = await this.json<QuickHeader>(`${name}.part/progress.json`);
    return h && checkHeader(h);
  }

  private async items(where: string, a: ArrayPlace, size: number, from: number, to: number): Promise<ArrayBuffer> {
    if (a.offset === undefined) return (await this.part(`${where}/${a.file ?? a.name}`, from * size, to * size)).data;
    const { data, tag } = await this.part(where, a.offset + from * size, a.offset + to * size);
    if (tag !== this.tag) throw new Replaced(`${where} was made again`);
    return data;
  }

  /** Rows and beads, each from one number up to another. `where`: the file, or the folder of one being made. */
  async stretch(where: string, header: QuickHeader, rows: [number, number], beads: [number, number]): Promise<{ rows: Record<ColumnName, ArrayBuffer>; beads: Uint8Array<ArrayBuffer> }> {
    const place = (name: string) => header.arrays.find((a) => a.name === name)!;
    const [b, ...columns] = await Promise.all([this.items(where, place('beads'), BEAD_BYTES, ...beads), ...COLUMN_NAMES.map((n) => this.items(where, place(n), COLUMNS[n][1], ...rows))]);
    return { rows: Object.fromEntries(COLUMN_NAMES.map((n, i) => [n, columns[i]])) as Record<ColumnName, ArrayBuffer>, beads: new Uint8Array(b) };
  }
}
