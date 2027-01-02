// The messages on port 28200, as written down in docs/architecture.md, "State for the browser".

export type RGBW = [number, number, number, number];

export interface Hello {
  type: 'hello';
  protocol: number;
  /** New every time the simulator starts. */
  session: string;
  printer: string;
  build: string;
  /** Which catalog structure the model uses. */
  structure?: string;
  units?: { length: string; temp: string; time: string };
  t: number;
  motors: string[];
  heaters: string[];
  sensors: string[];
  fans: string[];
  /** Turns per second of each fan at full speed. */
  fan_rps?: Record<string, number>;
  leds: Record<string, number>;
  displays: Record<string, [number, number]>;
  /** What `load_filament` takes, and each one's usual nozzle temperature. */
  materials?: Record<string, number>;
  /** Where the simulator measures the four corner heights, as nozzle positions. */
  corners?: [number, number][];
  beads: { plate: number; count: number };
  /** Seconds of frames it can send again. */
  history: number;
  controls: string[];
}

export interface DisplayPicture { width: number; height: number; on: boolean; contrast?: number; pixels: string }
export interface PrintStatus { state: string; file?: string; progress?: number; message?: string; [more: string]: unknown }

/** What a tool number holds, or last held if it isn't loaded. Its beads are this color. */
export interface Tool { material: string; color: string; loaded: boolean; [more: string]: unknown }

/** Something the simulator can break on purpose. */
export interface Fault { name: string; title: string; on: boolean }

/** A motor's driver as its registers are set, in amps RMS, and a sentence if something is wrong with it. */
export interface Driver { on: boolean; run: number; hold: number; microsteps: number; trouble: string | null }

/** Positions between two frames, evenly spaced; the last sample is the frame's own time. */
export interface Track {
  dt: number;
  motors: Record<string, number[]>;
  xyz: number[][];
  gantry: number[][];
  tap: number[];
}

/** The filament changer. `lanes[i].tip`: mm of path left to the nozzle; null if the lane is empty. */
export interface ChangerFrame {
  lanes: { tip: number | null; left?: number; material?: string; color?: string; slipped: number }[];
  /** The lane the extruder grips. */
  engaged: number | null;
  cuts: number; failed_cuts: number;
  /** What went wrong last, and when. */
  trouble: { t: number; what: string } | null;
}

/** The bead under the nozzle, not finished yet: where it began, then the bead record's own fields. */
export type Laying = [x: number, y: number, z: number, width_um: number, height_um: number, temp_c10: number, tool: number, kind: number];

export interface Frame {
  type?: 'frame';
  t: number;
  motors: Record<string, number>;
  xyz: [number, number, number];
  gantry: [number, number, number, number];
  tap: number;
  temps?: Record<string, number>;
  targets?: Record<string, number>;
  fans?: Record<string, number>;
  leds?: Record<string, RGBW[]>;
  displays?: Record<string, DisplayPicture>;
  /** Hertz of each beeper, or 0. Left out if there is none. */
  tones?: Record<string, number>;
  print?: PrintStatus;
  tools?: Record<string, Tool>;
  /** With a filament changer: colors of plastic that is part old, part new, by a bead's tool number, from 16. */
  mixes?: Record<string, string>;
  changer?: ChangerFrame;
  /** Slots whose part isn't the real printer's, and what's there now. Empty: as it really is. */
  parts?: Record<string, string | null>;
  faults?: Fault[];
  drivers?: Record<string, Driver>;
  /** Simulated seconds per real second lately. Under 1: the PC can't keep up. */
  pace?: number;
  simulation?: Simulation;
  beads?: number;
  plate?: number;
  laying?: Laying | null;
  /** Only while a print is off the bed. */
  moved?: Moved;
  track?: Track;
}

export interface Simulation {
  rate: number;
  mode: 'warn' | 'pause' | 'fail';
  paused: boolean;
  incident: null | { id: number; t: number; text: string; action: Simulation['mode']; plate: number };
}

/** A print that came off the bed. Beads from number `from` on, and the start of `laying`, are turned about the
 * printer's origin by `turn` radians, counterclockwise from above, then shifted by `x` and `y`, in mm. */
export interface Moved { from: number; x: number; y: number; turn: number }

export interface HistoryMessage { type: 'history'; frames: Frame[] }
export interface Reply { type: 'reply'; id: number; ok: boolean; error?: string; [more: string]: unknown }
export type ServerMessage = Hello | (Frame & { type: 'frame' }) | HistoryMessage | Reply;

export type PageMessage =
  | { beads_from: number; plate?: number }
  | { frames_from: number }
  | { rate: { hz: number; track: boolean } }
  | Command;
/** Its arguments sit beside `do` and `id`. */
export interface Command { do: string; id: number }

// Beads.

export const BEAD_BYTES = 32;
export const BEAD_HEADER_BYTES = 16;
export const BEAD_MAGIC = 0x44414542; // "BEAD"
export const BEAD_KINDS = ['unknown', 'outer wall', 'inner wall', 'solid fill', 'sparse fill', 'support', 'bridge', 'skirt', 'purge', 'string', 'top surface', 'overhang wall'] as const;

export interface Bead {
  x0: number; y0: number; z0: number; x1: number; y1: number; z1: number;
  width_um: number; height_um: number; temp_c10: number; tool: number; kind: number;
}

export function writeBead(view: DataView, at: number, b: Bead): void {
  view.setFloat32(at, b.x0, true); view.setFloat32(at + 4, b.y0, true); view.setFloat32(at + 8, b.z0, true);
  view.setFloat32(at + 12, b.x1, true); view.setFloat32(at + 16, b.y1, true); view.setFloat32(at + 20, b.z1, true);
  view.setUint16(at + 24, b.width_um, true); view.setUint16(at + 26, b.height_um, true); view.setUint16(at + 28, b.temp_c10, true);
  view.setUint8(at + 30, b.tool); view.setUint8(at + 31, b.kind);
}

export function readBead(view: DataView, at: number): Bead {
  return {
    x0: view.getFloat32(at, true), y0: view.getFloat32(at + 4, true), z0: view.getFloat32(at + 8, true),
    x1: view.getFloat32(at + 12, true), y1: view.getFloat32(at + 16, true), z1: view.getFloat32(at + 20, true),
    width_um: view.getUint16(at + 24, true), height_um: view.getUint16(at + 26, true), temp_c10: view.getUint16(at + 28, true),
    tool: view.getUint8(at + 30), kind: view.getUint8(at + 31),
  };
}

/** A whole bead message: header, then `count` records from `records`. */
export function packBeads(plate: number, first: number, records: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(BEAD_HEADER_BYTES + records.byteLength);
  const v = new DataView(out);
  v.setUint32(0, BEAD_MAGIC, true); v.setUint32(4, plate, true); v.setUint32(8, first, true); v.setUint32(12, records.byteLength / BEAD_BYTES, true);
  new Uint8Array(out, BEAD_HEADER_BYTES).set(records);
  return out;
}
