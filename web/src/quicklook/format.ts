// A quick look's file and folder, as written down in docs/architecture.md, "Quick look".
import type { Hello, Tool } from '../live/protocol.ts';

export const MAGIC = 'DWQUICK1';
/** Bytes before the header: the magic and the header's length. */
export const BEFORE = 12;

/** One of the print's arrays. In a finished file it's at `offset`; until then it's a `file` of its own. */
export interface ArrayPlace { name: string; type: string; length: number; offset?: number; file?: string }

/** Where a layer begins: its first bead, the time, the byte of the G-code, and its height. */
export interface Layer { bead: number; t: number; file: number; z: number }
/** A stretch that isn't tested, in seconds, with a sentence to show. */
export interface Skipped { from: number; to: number; what: string; text: string }
export interface Problem { t: number; file: number; text: string }
/** What a quick look came from. */
export interface Made {
  gcode: { name: string; bytes: number; sha256: string };
  /** Of the printer's Klipper config. */
  config_sha256: string;
  build: string;
  build_sha256: string;
  commit: string;
  uncommitted?: boolean;
}

export interface QuickHeader extends Omit<Hello, 'session' | 'leds' | 'displays' | 'history' | 'controls'> {
  quick: true;
  done: boolean;
  arrays: ArrayPlace[];
  /** For each of `motors`: radians for 1 mm of X, Y, Z and filament. */
  radians_per_mm: [number, number, number, number][];
  within_mm?: number;
  tools?: Record<string, Tool>;
  mixes?: Record<string, string>;
  layers?: Layer[];
  skipped?: Skipped[];
  problems?: Problem[];
  stopped?: Problem | null;
  notes?: string[];
  progress?: { share: number; seconds: number };
  made?: Made;
}

export interface QuickResult { name: string; file: string; bytes: number; t: number; beads: { count: number }; made: Made }
/** What there is for one printer. */
export interface QuickIndex { results: QuickResult[]; making: string | null; failed: { name: string; text: string } | null }

/** The timeline's columns, and the bytes of one value. */
export const COLUMNS = { t: ['f64', 8], extruder: ['f64', 8], file: ['u32', 4], beads_done: ['u32', 4], x: ['f32', 4], y: ['f32', 4], z: ['f32', 4] } as const;
export type ColumnName = keyof typeof COLUMNS;
export const COLUMN_NAMES = Object.keys(COLUMNS) as ColumnName[];

/** Not a quick look this page can read. Trying again won't help. */
export class Unreadable extends Error {}

/** The length of the header, from a file's first bytes. */
export function headerLength(start: ArrayBuffer): number {
  if (start.byteLength < BEFORE || new TextDecoder().decode(new Uint8Array(start, 0, 8)) !== MAGIC) throw new Unreadable('This isn\u2019t a quick look file.');
  return new DataView(start).getUint32(8, true);
}

/** Checks a header before anything relies on it. */
export function checkHeader(h: QuickHeader): QuickHeader {
  const wrong = (what: string) => new Unreadable(`The quick look can\u2019t be read: ${what}.`);
  if (h?.quick !== true || !Array.isArray(h.arrays)) throw wrong('it doesn\u2019t say it\u2019s a quick look');
  if (h.protocol !== 1) throw wrong(`it uses protocol ${h.protocol}; this page speaks 1`);
  const types: Record<string, string> = { beads: 'bead', ...Object.fromEntries(COLUMN_NAMES.map((n) => [n, COLUMNS[n][0]])) };
  let rows = -1;
  for (const [name, type] of Object.entries(types)) {
    const a = h.arrays.find((q) => q.name === name);
    if (!a) throw wrong(`there\u2019s no "${name}"`);
    if (a.type !== type) throw wrong(`"${name}" holds ${a.type}, not ${type}`);
    if (!Number.isSafeInteger(a.length) || a.length < 0 || (h.done && !Number.isSafeInteger(a.offset))) throw wrong(`"${name}" has no place or length`);
    if (name !== 'beads') { if (rows >= 0 && rows !== a.length) throw wrong(`"${name}" has ${a.length} rows, not ${rows}`); rows = a.length; }
  }
  if (h.radians_per_mm?.length !== h.motors?.length || h.radians_per_mm.some((r) => r?.length !== 4)) throw wrong('radians_per_mm doesn\u2019t match the motors');
  return h;
}
