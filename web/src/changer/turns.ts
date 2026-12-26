// How far each lane's gear, spool and rollers have turned. No 3D here, so it runs in Node's tests.

export type V3 = [number, number, number];
export interface Turning { part: string; center: V3; axis: V3; radius: number }
export interface LaneShape {
  group: string; gear: Turning; spool: Turning & { hub_radius: number; width: number }; rollers: Turning[]; filament: [V3, V3];
}
/** catalog/emu/changer.json. Lengths in mm, CAD axes: X right, Y back, Z up. */
export interface ChangerShape {
  model: string; lane_pitch: number; lanes: LaneShape[];
  /** How long the filament's path is, as simd has it. */
  tubes: { lane: number; shared: number; gears_to_nozzle: number };
}

/** One lane in simd's `changer.lanes`. An empty lane has a null `tip`, and no spool. */
export interface LaneState { tip: number | null; left?: number; material?: string; color?: string; slipped: number }

const FULL_MM = 400_000; // GUESS: a full 1 kg spool of 1.75 mm ABS; its winding then nearly reaches the rim

/** The radius the filament leaves the spool at, with `left` mm still on it. */
export function windingRadius(spool: LaneShape['spool'], left: number): number {
  const share = Math.min(1, Math.max(0, left / FULL_MM));
  const hub = spool.hub_radius ** 2, rim = (spool.radius * 0.95) ** 2;
  return Math.sqrt(hub + (rim - hub) * share);
}

/** Radians the spool turns while what's left goes from `from` to `to` mm. The winding gets thinner on the way. */
export function spoolTurn(spool: LaneShape['spool'], from: number, to: number): number {
  return (from - to) / windingRadius(spool, (from + to) / 2);
}

/** Follows one lane. Jumps (a new spool, a rewound replay) set it without spinning. */
export class LaneTurns {
  gear = 0; spool = 0; rollers: number[];
  private shape: LaneShape;
  private left: number | undefined;
  constructor(shape: LaneShape) { this.shape = shape; this.rollers = shape.rollers.map(() => 0); }

  /** `motor`: the lane motor's angle in simd's `motors`, in radians. The gear sits on its shaft. */
  update(state: LaneState | undefined, motor: number | undefined) {
    if (motor !== undefined) this.gear = motor;
    const left = state?.left;
    if (left !== undefined && this.left !== undefined && Math.abs(left - this.left) < 5000) {
      const turn = spoolTurn(this.shape.spool, this.left, left);
      this.spool += turn;
      this.shape.rollers.forEach((r, i) => { this.rollers[i]! -= turn * this.shape.spool.radius / r.radius; });
    }
    this.left = left;
  }
}

/** 4x4, column by column as three.js has it: turns by `angle` about `axis` through `center`, in glTF's axes and meters. */
export function turnAbout(center: V3, axis: V3, angle: number): number[] {
  const toGltf = ([x, y, z]: V3): V3 => [x, z, -y];
  const at = toGltf(center).map((v) => v / 1000);
  const n = Math.hypot(...axis);
  const [x, y, z] = toGltf(axis).map((v) => v / n) as V3;
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  const r = [
    t * x * x + c, t * x * y + s * z, t * x * z - s * y,
    t * x * y - s * z, t * y * y + c, t * y * z + s * x,
    t * x * z + s * y, t * y * z - s * x, t * z * z + c,
  ];
  const move = [0, 1, 2].map((i) => at[i]! - (r[i]! * at[0]! + r[3 + i]! * at[1]! + r[6 + i]! * at[2]!));
  return [r[0]!, r[1]!, r[2]!, 0, r[3]!, r[4]!, r[5]!, 0, r[6]!, r[7]!, r[8]!, 0, move[0]!, move[1]!, move[2]!, 1];
}
