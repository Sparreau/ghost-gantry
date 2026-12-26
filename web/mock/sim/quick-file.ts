// Makes small quick look files for the tests, in the format of docs/architecture.md, "Quick look".
import { BEAD_BYTES, writeBead, type Bead } from '../../src/live/protocol.ts';
import type { QuickHeader } from '../../src/quicklook/format.ts';

export interface Row { t: number; x: number; y: number; z: number; e: number; file: number; beads: number }
export interface Print { rows: Row[]; beads: Bead[]; header: Partial<QuickHeader> }

/** Squares, 20 mm wide, one a layer: a second and a bead for each side, after two seconds of standing still. */
export function squares(layers: number): Print {
  const rows: Row[] = [{ t: 0, x: 0, y: 0, z: 5, e: 0, file: 0, beads: 0 }], beads: Bead[] = [], starts: NonNullable<QuickHeader['layers']> = [];
  const corner = [[100, 100], [120, 100], [120, 120], [100, 120]];
  let t = 2;
  for (let l = 0; l < layers; l++) {
    const z = 0.2 * (l + 1);
    rows.push({ t, x: 100, y: 100, z, e: beads.length, file: 100 * beads.length, beads: beads.length }); starts.push({ bead: beads.length, t, file: 100 * beads.length, z });
    for (let s = 0; s < 4; s++) {
      const [x0, y0] = corner[s], [x1, y1] = corner[(s + 1) % 4];
      beads.push({ x0, y0, z0: z, x1, y1, z1: z, width_um: 420, height_um: 200, temp_c10: 2500, tool: 0, kind: 1 + (l % 3) });
      t++; rows.push({ t, x: x1, y: y1, z, e: beads.length, file: 100 * beads.length, beads: beads.length });
    }
    t += 0.1;
  }
  return { rows, beads, header: { t: t + 0.5, layers: starts } };
}

export function arrays(p: Print): Record<string, Uint8Array<ArrayBuffer>> {
  const bytes = (a: ArrayLike<number> & { buffer: ArrayBufferLike }) => new Uint8Array(a.buffer as ArrayBuffer), records = new ArrayBuffer(p.beads.length * BEAD_BYTES), v = new DataView(records);
  p.beads.forEach((b, i) => writeBead(v, i * BEAD_BYTES, b));
  const f64 = (k: keyof Row) => bytes(Float64Array.from(p.rows, (r) => r[k])), f32 = (k: keyof Row) => bytes(Float32Array.from(p.rows, (r) => r[k])), u32 = (k: keyof Row) => bytes(Uint32Array.from(p.rows, (r) => r[k]));
  return { beads: new Uint8Array(records), t: f64('t'), extruder: f64('e'), file: u32('file'), beads_done: u32('beads'), x: f32('x'), y: f32('y'), z: f32('z') };
}

const TYPES: Record<string, string> = { beads: 'bead', t: 'f64', extruder: 'f64', file: 'u32', beads_done: 'u32', x: 'f32', y: 'f32', z: 'f32' };

/** A header with places for the arrays: offsets in a finished file, files of their own before that. */
export function header(p: Print, done: boolean, offsets?: number[]): QuickHeader {
  const a = arrays(p);
  return {
    type: 'hello', protocol: 1, printer: 'SIM test', build: 'voron-24', structure: 'voron24-350', t: 0,
    motors: ['stepper_x', 'stepper_y', 'stepper_z', 'extruder'], heaters: ['extruder'], sensors: ['extruder'], fans: ['fan'], beads: { plate: 0, count: p.beads.length },
    quick: true, done, radians_per_mm: [[0.5, 0.5, 0, 0], [0.5, -0.5, 0, 0], [0, 0, 2, 0], [0, 0, 0, 3]], tools: { 0: { material: 'ABS', color: '#c01818', loaded: true } }, mixes: {},
    layers: [], skipped: [{ from: 0, to: 2, what: 'homing', text: 'Homing. Not tested.' }], problems: [], stopped: null, notes: ['The bed is flat.'], progress: { share: done ? 1 : 0.5, seconds: 3 },
    made: { gcode: { name: 'squares.gcode', bytes: 100 * p.beads.length, sha256: '0'.repeat(64) }, config_sha256: '1'.repeat(64), build: 'printers/voron-24/build.toml', build_sha256: '2'.repeat(64), commit: '3'.repeat(40) },
    ...p.header,
    arrays: Object.keys(TYPES).map((name, i) => ({ name, type: TYPES[name], length: name === 'beads' ? p.beads.length : p.rows.length, ...(done ? { offset: offsets?.[i] ?? 0 } : { file: name }) })),
  };
}

/** A whole file. */
export function file(p: Print): Uint8Array {
  const all = Object.values(arrays(p)), room = JSON.stringify(header(p, true, all.map(() => 2 ** 40))).length + 20;
  const from = Math.ceil((12 + room) / 8) * 8, offsets: number[] = [];
  let end = from;
  for (const a of all) { offsets.push(end); end = Math.ceil((end + a.byteLength) / 8) * 8; }
  const out = new Uint8Array(end).fill(0), text = new TextEncoder().encode(JSON.stringify(header(p, true, offsets)));
  out.set(new TextEncoder().encode('DWQUICK1')); new DataView(out.buffer).setUint32(8, from - 12, true); out.fill(32, 12, from); out.set(text, 12);
  all.forEach((a, i) => out.set(a, offsets[i]));
  return out;
}
