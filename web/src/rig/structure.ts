// TypeScript form of catalog/voron24/structure.schema.json, and the checks a schema can't make.
// Lengths in mm, printer axes (X right, Y back, Z up), as the parts stand in the CAD model.

export type V3 = [number, number, number];
export type Corners = [number, number, number, number];

export type Motion =
  | { type: 'fixed' }
  | { type: 'gantry' }
  | { type: 'corner'; corner: string }
  | { type: 'slide'; by: 'x' | 'y' | 'tap'; axis: V3 };

export interface Body { id: string; label?: string; parent?: string; motion: Motion; nodes?: string[] }

export type Drives = 'x+y' | 'x-y' | 'z0' | 'z1' | 'z2' | 'z3' | 'extruder';
export interface Motor {
  id: string; body: string; center: V3; axis: V3; turns?: 1 | -1; drives?: Drives; nodes?: string[];
}

export interface Wheel {
  id: string; kind: 'pulley' | 'idler' | 'bearing' | 'gear'; body: string; center: V3; axis: V3;
  width: number; teeth?: number; radius?: number; bore?: number; flange?: number; shaft?: string;
  meshes_with?: string; internal?: boolean;
  planet?: { sun: string; ring_teeth: number; carrier: string };
  filament?: { pushed_by: string; per_turn?: number };
  nodes?: string[];
}

export type Contact = 'teeth' | 'back';
export type PathStep = { wheel: string; contact: Contact } | { anchor: { body: string; at: V3 } };
export interface Belt {
  id: string; label?: string; body: string; normal: V3; teeth_side: 'left' | 'right'; path: PathStep[];
  width: number; pitch?: number; thickness?: number; tooth_height?: number; pitch_line?: number;
  nodes?: string[];
}

export interface Rail { id: string; body: string; start: V3; end: V3; up: V3; size?: string; nodes?: string[] }
export interface Carriage {
  id: string; rail: string; body: string; center: V3; size?: string; nodes?: string[]; ball_nodes?: string[];
}
export interface Fan {
  id: string; stream?: string; body: string; center: V3; axis: V3; turns?: 1 | -1; kind?: 'axial' | 'blower';
  radius: number; hub_radius?: number; depth?: number; blades?: number; max_rpm?: number; nodes?: string[];
}
export interface ChainEnd { body: string; at: V3; dir: V3 }
export interface Chain {
  id: string; kind: 'chain' | 'cable' | 'tube'; from: ChainEnd; to: ChainEnd; length: number;
  bend_radius?: number; width?: number; height?: number; pitch?: number; sag?: V3; nodes?: string[]; link_node?: string;
}
export interface Light {
  stream: string; index?: number; body: string; center: V3; normal?: V3; size?: [number, number];
  color?: string; nodes?: string[];
}
export interface Display {
  id: string; body: string; center: V3; normal: V3; up: V3; size: [number, number];
  backlight?: { stream: string; index?: number }; nodes?: string[];
}
export interface Hot { stream: string; part: 'nozzle' | 'heater' | 'bed' | 'other'; body: string; nodes?: string[] }

export interface Structure {
  schema: 1; printer: string; source?: string;
  model?: { files: string[]; without?: string[]; origin?: V3; /** Where a file's own origin is, mm. */ place?: Record<string, V3> };
  pose: { xyz: V3; gantry?: Corners; tap?: number };
  build: { min: V3; max: V3 };
  nozzle: { body: string; at: V3 };
  corners: { id: string; motor: string; at: V3 }[];
  bodies: Body[]; motors: Motor[]; wheels: Wheel[]; belts: Belt[];
  rails?: Rail[]; carriages?: Carriage[]; fans?: Fan[]; chains?: Chain[];
  lights?: Light[]; displays?: Display[]; hot?: Hot[];
}

export const GT2 = { pitch: 2, thickness: 1.38, tooth_height: 0.75, pitch_line: 0.254 } as const;

const DRIVES: Record<string, Drives> = {
  stepper_x: 'x+y', stepper_y: 'x-y', stepper_z: 'z0', stepper_z1: 'z1', stepper_z2: 'z2',
  stepper_z3: 'z3', extruder: 'extruder',
};
export const drivesOf = (m: Motor): Drives | undefined => m.drives ?? DRIVES[m.id];

/** Radius of the belt's pitch line round a wheel: the radius that turns belt travel into angle. */
export function pitchRadius(belt: Belt, wheel: Wheel, contact: Contact): number {
  const pitch = belt.pitch ?? GT2.pitch;
  const line = belt.pitch_line ?? GT2.pitch_line;
  const tooth = belt.tooth_height ?? GT2.tooth_height;
  const back = (belt.thickness ?? GT2.thickness) - tooth - line;
  const meshed = wheel.teeth ? (wheel.teeth * pitch) / (2 * Math.PI) : 0;
  if (contact === 'teeth') return wheel.teeth ? meshed : wheel.radius! + tooth + line;
  return (wheel.radius ?? meshed - line) + back;
}

/** Everything wrong with a structure, in words. An empty list means the rig can use it. */
export function problems(s: Structure): string[] {
  const out: string[] = [];
  const bodies = new Map(s.bodies.map((b) => [b.id, b]));
  const wheels = new Map(s.wheels.map((w) => [w.id, w]));
  const dup = (kind: string, ids: string[]) => {
    const seen = new Set<string>();
    for (const id of ids) seen.has(id) ? out.push(`${kind} "${id}" is listed twice`) : seen.add(id);
  };
  dup('body', s.bodies.map((b) => b.id)); dup('wheel', s.wheels.map((w) => w.id));
  dup('belt', s.belts.map((b) => b.id)); dup('motor', s.motors.map((m) => m.id));
  const body = (id: string, who: string) => { if (!bodies.has(id)) out.push(`${who}: no body "${id}"`); };

  if (bodies.get('frame')?.motion.type !== 'fixed') out.push('body "frame" with a fixed motion is missing');
  const seen = new Set<string>();
  for (const b of s.bodies) {
    if (b.motion.type !== 'fixed' && !b.parent) out.push(`body "${b.id}" moves but has no parent`);
    if (b.parent && !seen.has(b.parent)) out.push(`body "${b.id}": parent "${b.parent}" must be listed before it`);
    if (b.motion.type === 'corner' && !s.corners.some((c) => c.id === (b.motion as { corner: string }).corner)) out.push(`body "${b.id}": no corner "${(b.motion as { corner: string }).corner}"`);
    seen.add(b.id);
  }
  body(s.nozzle.body, 'nozzle');
  for (let i = 0; i < 3; i++) {
    if (Math.abs(s.nozzle.at[i] - s.pose.xyz[i]) > 0.05) { out.push('nozzle.at and pose.xyz disagree: both are the nozzle tip in the model'); break; }
  }
  for (const c of s.corners) if (!s.motors.some((m) => m.id === c.motor)) out.push(`corner "${c.id}": no motor "${c.motor}"`);
  for (const m of s.motors) body(m.body, `motor "${m.id}"`);

  for (const w of s.wheels) {
    body(w.body, `wheel "${w.id}"`);
    if (w.kind === 'bearing' ? !w.radius : !w.teeth) out.push(`wheel "${w.id}": a ${w.kind} needs ${w.kind === 'bearing' ? 'a radius' : 'a tooth count'}`);
    if (w.meshes_with && !wheels.get(w.meshes_with)?.teeth) out.push(`wheel "${w.id}": meshes with "${w.meshes_with}", which isn't a gear`);
    if (w.filament) {
      const by = wheels.get(w.filament.pushed_by);
      if (!w.radius) out.push(`wheel "${w.id}": needs a radius to roll on the filament`);
      if (!by) out.push(`wheel "${w.id}": no wheel "${w.filament.pushed_by}"`);
      else if (!w.filament.per_turn && !by.radius) out.push(`wheel "${w.id}": give ${w.filament.pushed_by} a radius, or say how much filament a turn of it moves`);
    }
    if (w.planet && !wheels.get(w.planet.sun)?.teeth) out.push(`wheel "${w.id}": no sun gear "${w.planet.sun}"`);
    const users = s.belts.filter((b) => b.path.some((p) => 'wheel' in p && p.wheel === w.id));
    if (!users.length && !w.shaft && !w.meshes_with && !w.planet && !w.filament) out.push(`wheel "${w.id}": nothing turns it (no belt, shaft, gear or filament)`);
  }

  for (const b of s.belts) {
    const who = `belt "${b.id}"`;
    body(b.body, who);
    const n = Math.hypot(...b.normal);
    const height = (p: V3) => (p[0] * b.normal[0] + p[1] * b.normal[1] + p[2] * b.normal[2]) / n;
    const at: [string, number][] = [];
    const anchors = b.path.filter((p) => 'anchor' in p).length;
    const ends = 'anchor' in b.path[0] && 'anchor' in b.path[b.path.length - 1];
    if (anchors !== 0 && !(anchors === 2 && ends)) out.push(`${who}: an open belt has an anchor at each end and nowhere else; a loop has none`);
    for (const p of b.path) {
      if ('anchor' in p) { body(p.anchor.body, who); at.push(['an anchor', height(p.anchor.at)]); continue; }
      const w = wheels.get(p.wheel);
      if (!w) { out.push(`${who}: no wheel "${p.wheel}"`); continue; }
      at.push([`wheel "${w.id}"`, height(w.center)]);
      const dot = Math.abs(w.axis[0] * b.normal[0] + w.axis[1] * b.normal[1] + w.axis[2] * b.normal[2]) / n / Math.hypot(...w.axis);
      if (dot < 0.9995) out.push(`${who}: wheel "${w.id}" isn't square to the belt`);
      if (p.contact === 'teeth' && w.teeth === undefined && w.kind !== 'bearing') out.push(`${who}: wheel "${w.id}" has no teeth`);
    }
    const mid = at.reduce((a, [, h]) => a + h, 0) / at.length;
    for (const [name, h] of at) if (Math.abs(h - mid) > 1) out.push(`${who}: ${name} is ${(h - mid).toFixed(2)} mm out of the belt's plane`);
  }
  for (const r of s.rails ?? []) body(r.body, `rail "${r.id}"`);
  for (const c of s.carriages ?? []) {
    body(c.body, `carriage "${c.id}"`);
    if (!s.rails?.some((r) => r.id === c.rail)) out.push(`carriage "${c.id}": no rail "${c.rail}"`);
  }
  for (const f of s.fans ?? []) body(f.body, `fan "${f.id}"`);
  for (const c of s.chains ?? []) { body(c.from.body, `chain "${c.id}"`); body(c.to.body, `chain "${c.id}"`); }
  for (const l of s.lights ?? []) body(l.body, `light "${l.stream}"`);
  for (const d of s.displays ?? []) body(d.body, `display "${d.id}"`);
  for (const h of s.hot ?? []) body(h.body, `hot part "${h.stream}"`);
  return out;
}
