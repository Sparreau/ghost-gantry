// What a part is doing right now, for its card: motors, fans, heaters and boards.
import * as THREE from 'three/webgpu';
import type { LiveState } from '../live/history';
import type { Part } from '../model/types';
import type { Printer } from './printer';

export interface Reading { label: string; value: string; bad?: boolean }
type Read = (s: LiveState) => Reading[];

const NEAR_MM = 25;
const degrees = (c: number | undefined) => (c === undefined ? '–' : `${c.toFixed(1)} °C`);

export class Readings {
  private of = new Map<Part, Read>();
  /** Where the chosen motor was, to work out its speed. */
  private seen: { id: string; t: number; angle: number } | null = null;

  /** The printer must stand as its model was drawn: that's how motors and fans find their parts. */
  constructor(printer: Printer) {
    const { rig, parts } = printer, inPrinter = new THREE.Matrix4();
    rig.axes.updateWorldMatrix(true, true); inPrinter.copy(rig.axes.matrixWorld).invert();
    const middle = (p: Part) => { const b = new THREE.Box3(); for (const m of p.meshes) b.expandByObject(m); return b.getCenter(new THREE.Vector3()).applyMatrix4(inPrinter); };
    const nearest = (what: RegExp, at: number[], limit: number) => {
      const c = new THREE.Vector3(...at); let best: Part | null = null, least = limit;
      for (const p of parts) if (what.test(p.name)) { const d = middle(p).distanceTo(c); if (d < least) { least = d; best = p; } }
      return best;
    };
    for (const m of rig.structure.motors) {
      const p = nearest(/^(?!.*(mount|cover|plate)).*(nema ?\d+|motor)/i, m.center, NEAR_MM * 2);
      if (p) this.of.set(p, (s) => this.motor(m.id, s));
    }
    for (const f of rig.structure.fans ?? []) for (const p of parts) {
      if (!/fan|impeller|turbine|blower/i.test(p.name) || /grill|support|retainer|duct|mount/i.test(p.name)) continue;
      if (middle(p).distanceTo(new THREE.Vector3(...f.center)) < NEAR_MM) this.of.set(p, (s) => {
        const share = s.fans[f.stream ?? f.id] ?? 0;
        return [{ label: 'Speed', value: share > 0.001 ? `${Math.round(share * (f.max_rpm ?? 0)).toLocaleString('en-US')} rpm, ${Math.round(share * 100)}%` : 'Stopped' }];
      });
    }
    for (const p of parts) {
      if (this.of.has(p)) continue;
      if (/hotend$/.test(p.group) || /^nozzle/i.test(p.name)) this.of.set(p, (s) => [...heater(s, 'extruder'), ...(/^nozzle/i.test(p.name) ? [{ label: 'At', value: `X ${s.xyz[0].toFixed(2)}  Y ${s.xyz[1].toFixed(2)}  Z ${s.xyz[2].toFixed(2)}` }] : [])]);
      else if (/frame\/bed$/.test(p.group) && /heater|plate|sheet|magnet|pei/i.test(p.name)) this.of.set(p, (s) => heater(s, 'heater_bed'));
      else if (/^octopus$/i.test(p.name)) this.of.set(p, (s) => board(s, 'mcu_temp'));
      else if (/^ebb/i.test(p.name)) this.of.set(p, (s) => board(s, 'ebb_temp'));
    }
  }

  read(p: Part, s: LiveState): Reading[] { return this.of.get(p)?.(s) ?? []; }

  private motor(id: string, s: LiveState): Reading[] {
    const was = this.seen?.id === id ? this.seen : null, angle = s.motors[id] ?? 0, d = s.drivers[id];
    const rpm = was && Math.abs(s.t - was.t) > 1e-4 ? ((angle - was.angle) / (s.t - was.t)) * 60 / (2 * Math.PI) : 0;
    this.seen = { id, t: s.t, angle };
    const turning = Math.abs(rpm) > 0.05, name = id.replace('stepper_', '').toUpperCase();
    return [
      { label: 'Motor', value: id === 'extruder' ? 'Extruder' : name },
      { label: 'Speed', value: d && !d.on ? 'Off' : turning ? `${rpm.toFixed(Math.abs(rpm) < 10 ? 1 : 0).replace('-', '−')} rpm` : 'Holding still' },
      ...(d ? [{ label: 'Current', value: d.on ? `${(turning ? d.run : d.hold).toFixed(2)} A` : 'None' }, { label: 'Driver', value: d.trouble ?? `TMC2209, ${d.microsteps} microsteps`, bad: !!d.trouble }] : []),
    ];
  }
}

const heater = (s: LiveState, id: string): Reading[] => [
  { label: 'Now', value: degrees(s.temps[id]) }, { label: 'Target', value: s.targets[id] ? degrees(s.targets[id]) : 'Off' }];
const board = (s: LiveState, id: string): Reading[] => (id in s.temps ? [{ label: 'Chip', value: degrees(s.temps[id]) }] : []);
