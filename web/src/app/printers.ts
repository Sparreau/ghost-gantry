// The simulated printers this page can show. Everything is on this PC: no real
// printer has an address here, or anywhere else in this project.
import type { Palette } from '../materials/assign';
import type { FrameFinish } from '../materials/library';

export interface SimPrinter {
  /** Name of its folder in printers/. */
  id: string;
  /** `simd`'s state for the page, the simulated Mainsail, and Moonraker by way of the page's own server. */
  state: string;
  mainsail: string;
  /** Empty for a simulator whose Moonraker the page doesn't know. */
  moonraker: string;
  /** Used until the simulator says otherwise. */
  structure: string;
  /** The filament changer beside it, a folder in catalog/. */
  changer?: string;
  /** The colors in its lanes when it's switched on: `spools` in its machine.toml. */
  spools?: string[];
  /** Nobody has built it yet, so the page mustn't speak of the real one. */
  design?: true;
  /** The colors of its printed parts and frame. */
  look: Palette & { frame: FrameFinish };
}

/** Built for the app (compose.yaml), where everything is at the page's own address: web/server/serve.ts. */
export const IN_APP = import.meta.env?.MODE === 'server';
/** A printer as host/printer.py describes it: `for_page`. */
export interface Listed { id: string; structure: string; ports: { simd: number; moonraker: number; mainsail: number }; look: SimPrinter['look']; changer?: string; spools?: string[]; design?: true }

/** Where each one answers: in the app at the page's own address, otherwise at its own ports. */
export function placed({ ports, ...p }: Listed): SimPrinter {
  if (IN_APP) return { ...p, state: `${location.origin.replace(/^http/, 'ws')}/state/${p.id}`, mainsail: `/sim/${p.id}/`, moonraker: `/sim/${p.id}` };
  return { ...p, state: `ws://127.0.0.1:${ports.simd}/state`, mainsail: `http://127.0.0.1:${ports.mainsail}`, moonraker: `/moonraker/${p.id}` };
}

/** Every folder in printers/, once `findPrinters` has asked the page's server. */
export const PRINTERS: SimPrinter[] = [];
export async function findPrinters(): Promise<void> {
  const r = await fetch('/printers.json');
  if (!r.ok) throw new Error(`the list of printers is missing (${r.status})`);
  PRINTERS.splice(0, Infinity, ...(await r.json() as Listed[]).map(placed));
  if (!PRINTERS.length) throw new Error('there are no printers in printers/');
}

/** What starts it. For work on the page, a command for PowerShell in the project folder. */
export const startCommand = (p: SimPrinter): string | (() => Promise<void>) => IN_APP ? async () => {
  const r = await fetch(`/printers/${p.id}/on`, { method: 'POST' });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error?.message ?? `The app answered ${r.status}`);
} : `uv run --no-project python host/workshop.py start ${p.id}`;

/** What makes a printer's 3D models, in the project folder: get-models.cmd is for Windows only. */
export const modelsCommand = (id: string, windows = /Windows/.test(navigator.userAgent)): string => windows ? `.\\get-models.cmd ${id}`
  : `docker compose build models && docker compose run --rm models ${id}`;

/** Making a quick look of the largest file takes about this much for a while: the file and Klipper's moves. */
const ROOM = 2e9;
/** In the app, whether its disk is too full to go on. */
export const diskTrouble = async (): Promise<string | null> => IN_APP ? troubleOf(await (await fetch('/workshop.json')).json()) : null;
export const troubleOf = ({ disk }: { disk: { free: number; size: number } }): string | null => disk.free >= ROOM ? null
  : `The disk is ${disk.free < 1e8 ? '' : 'nearly '}full: ${(disk.free / 1e9).toFixed(1)} GB of ${Math.round(disk.size / 1e9)} left. Delete prints in Mainsail, or make room on this PC.`;

export interface JobInfo { layers?: number; seconds?: number; layerHeight?: number }

/** Klipper's own words, which Moonraker sometimes wraps in a Python dictionary. */
const plain = (m?: string) => m && (/'message': (['"])([\s\S]*?)\1[,}]/.exec(m)?.[2].replace(/\\n/g, ' ') ?? m);

async function ask(p: SimPrinter, path: string, init?: RequestInit) {
  if (!p.moonraker) throw new Error("This page doesn't know this simulator's Moonraker.");
  const r = await fetch(p.moonraker + path, init);
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(plain(body?.error?.message) ?? `Moonraker answered ${r.status}`);
  return body?.result ?? body;
}

/** What the slicer wrote into a file: layers and time. */
export async function jobInfo(p: SimPrinter, file: string): Promise<JobInfo> {
  const m = await ask(p, `/server/files/metadata?filename=${encodeURIComponent(file)}`);
  return { layers: m.layer_count ?? undefined, seconds: m.estimated_time ?? undefined, layerHeight: m.layer_height ?? undefined };
}

/** Uploads G-code to the simulated printer and starts it, as OrcaSlicer's "Upload and print" does. */
export function printFile(p: SimPrinter, file: File, onProgress: (share: number) => void): Promise<void> {
  return new Promise((done, fail) => {
    if (!p.moonraker) { fail(new Error("This page doesn't know this simulator's Moonraker.")); return; }
    const form = new FormData(); form.append('print', 'true'); form.append('path', ''); form.append('file', file, file.name);
    const r = new XMLHttpRequest(); r.open('POST', `${p.moonraker}/api/files/local`);
    r.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    r.onerror = () => fail(new Error("the simulated printer's Moonraker didn't answer"));
    r.onload = () => {
      let body: any = null; try { body = JSON.parse(r.responseText); } catch { /* below */ }
      if (r.status >= 400) fail(new Error(body?.error?.message ?? `Moonraker answered ${r.status}`));
      else if (!(body?.result ?? body)?.print_started) fail(new Error("Moonraker took the file but didn't start it. Is another print running?"));
      else done();
    };
    r.send(form);
  });
}

/** The start of a G-code file on the printer, where slicers write what stands where on the plate. */
export async function fileStart(p: SimPrinter, file: string): Promise<Blob | null> {
  if (!p.moonraker) return null;
  const r = await fetch(`${p.moonraker}/server/files/gcodes/${file.split('/').map(encodeURIComponent).join('/')}`, { headers: { Range: `bytes=0-${(4 << 20) - 1}` } });
  return r.ok ? r.blob() : null;
}

export const stopPrint = (p: SimPrinter) => ask(p, '/printer/print/cancel', { method: 'POST' });
/** After an emergency stop, or any other shutdown. */
export const restartKlipper = (p: SimPrinter) => ask(p, '/printer/firmware_restart', { method: 'POST' });
/** Runs G-code and waits until it's done. */
export const gcode = (p: SimPrinter, script: string) => ask(p, '/printer/gcode/script', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ script }) });
/** Its config's own macro for this, which may do more than move the filament. Voron's stock config has none,
 * and Klipper only grumbles about a command it doesn't know, so then it's plain moves of at most 50 mm:
 * more than that takes a setting that not every config has. */
export async function filament(p: SimPrinter, way: 'LOAD' | 'UNLOAD') {
  const { objects } = await ask(p, '/printer/objects/list') as { objects: string[] }, name = `${way}_FILAMENT`;
  if (objects.some((o) => o.toUpperCase() === `GCODE_MACRO ${name}`)) return name;
  return ['SAVE_GCODE_STATE NAME=hands', 'M83', ...(way === 'LOAD' ? ['G1 E50 F240', 'G1 E30 F180'] : ['G1 E-50 F1500']), 'RESTORE_GCODE_STATE NAME=hands'].join('\n');
}
/** What the heaters are asked for, in °C, and whether there's a print under way. */
export interface Heaters { fan?: number; extruder: number; heater_bed: number; printing: boolean }
export async function heaters(p: SimPrinter): Promise<Heaters> {
  const { status: s } = await ask(p, '/printer/objects/query?extruder=target&heater_bed=target&fan=speed&print_stats=state');
  return { fan: s.fan?.speed, extruder: s.extruder?.target ?? 0, heater_bed: s.heater_bed?.target ?? 0, printing: /printing|paused/.test(s.print_stats?.state ?? '') };
}

/** What the simulated Klipper is busy with, in a word or two; its case light, 0 to 1; the print's layers;
 * and why it has shut down, if it has. Null: it doesn't say. */
export interface Doing { doing: string | null; caseLight: number | null; layers: number | null; down: string | null }
export const NOTHING: Doing = { doing: null, caseLight: null, layers: null, down: null };

export async function whatItDoes(p: SimPrinter): Promise<Doing> {
  const { status: s } = await ask(p, '/printer/objects/query?webhooks&idle_timeout&print_stats&toolhead=homed_axes&quad_gantry_level&heater_bed=temperature,target&extruder=temperature,target&output_pin%20caselight');
  const light = s['output_pin caselight']?.value;
  const cold = (h?: { temperature: number; target: number }) => !!h && h.target > 0 && h.temperature < h.target - 3;
  const homed = String(s.toolhead?.homed_axes ?? 'xyz'), printing = s.print_stats?.state === 'printing';
  let doing: string | null = null;
  // Klipper calls itself "Printing" whenever it's carrying out commands, print or not.
  if (s.idle_timeout?.state === 'Printing') {
    // While a print starts, whatever isn't done yet is what its start macro is doing.
    if (!printing && (cold(s.extruder) || cold(s.heater_bed))) doing = 'Heating';
    else if (!['x', 'y', 'z'].every((a) => homed.includes(a))) doing = 'Homing';
    else if (printing && s.quad_gantry_level?.applied === false) doing = 'Leveling the gantry';
    else if (cold(s.extruder) || cold(s.heater_bed)) doing = 'Heating';
    else if (!printing) doing = s.print_stats?.state === 'cancelled' ? 'Canceling' : 'Moving';
  } else if (!printing && (cold(s.extruder) || cold(s.heater_bed))) doing = 'Heating';
  const hooks = s.webhooks, down = hooks?.state === 'shutdown' || hooks?.state === 'error' ? String(hooks.state_message ?? '').split('\n')[0] : null;
  return { doing, caseLight: typeof light === 'number' ? light : null, layers: s.print_stats?.info?.total_layer ?? null, down };
}

/** A different simulator needs a fresh rig, link, controls and playback history. */
export function printerUrl(href: string, id: string): string {
  const u = new URL(href);
  u.searchParams.set('printer', id);
  for (const key of ['state', 'quick']) u.searchParams.delete(key);
  return u.href;
}
