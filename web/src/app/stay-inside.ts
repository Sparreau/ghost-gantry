// Keeps the camera in the room while you turn, zoom and pan. Where a wall, the ceiling or the floor is in
// the way it comes closer to what you look at, and goes back out once there's space again. It never looks up
// through the bench. The back wall is too close to the printer for that, so it steps aside instead (room.ts).

interface Spot { x: number; y: number; z: number }
type Range = readonly [number, number];
interface Box { x: Range; y: Range; z: Range }
/** The part of OrbitControls this needs. */
interface Orbit { target: Spot; maxPolarAngle: number; update(seconds?: number | null): boolean }

/** Where the camera may be, m: the inside of the room, less 15 cm (12 at the front, for the widest views). */
export const ROOM: Box = { x: [-1.6, 2.0], y: [-0.77, 1.65], z: [-2.6, 2.78] };
/** What it may look at: things on the bench and above it. */
export const SUBJECT: Box = { x: [-1.2, 1.25], y: [0, 1.4], z: [-0.36, 1.2] };
/** The bench's top is at height 0. The camera stays this far above it. */
const BENCH = { x: [-1.2, 1.25] as Range, z: [-0.36, 0.52] as Range }, ABOVE = 0.03;

const clamp = (v: number, [least, most]: Range) => Math.min(Math.max(v, least), most);
const within = (v: number, [least, most]: Range) => v >= least && v <= most;
/** How far it is from `from` to the end of the range, going `by` for each meter. */
const until = (from: number, by: number, [least, most]: Range) => (Math.abs(by) < 1e-9 ? Infinity : ((by > 0 ? most : least) - from) / by);

/** How far the camera can go from `from` in the direction `way`, one meter long. */
export const space = (from: Spot, way: Spot) => Math.min(until(from.x, way.x, ROOM.x), until(from.y, way.y, ROOM.y), until(from.z, way.z, ROOM.z));

/** The largest angle from straight up at which the camera still sees `target` over the bench's edge. */
export function lowest(target: Spot, eye: Spot, most: number) {
  if (!within(target.x, BENCH.x) || !within(target.z, BENCH.z)) return most;
  const x = eye.x - target.x, z = eye.z - target.z, flat = Math.hypot(x, z);
  if (flat < 1e-6) return most;
  const edge = Math.min(until(target.x, x / flat, BENCH.x), until(target.z, z / flat, BENCH.z));
  return Math.min(most, Math.PI / 2 + Math.atan2(target.y - ABOVE, Math.max(Math.min(edge, Math.hypot(flat, eye.y - target.y)), 1e-3)));
}

export class StayInside {
  /** How far away you asked to be, and how far that leaves the camera. */
  private wanted = 0;
  private shown = 0;
  private readonly most: number;
  private readonly eye: Spot;
  private readonly orbit: Orbit;

  /** From here on, every update of these controls keeps to the room. */
  constructor(eye: Spot, orbit: Orbit) {
    this.eye = eye; this.orbit = orbit; this.most = orbit.maxPolarAngle;
    const update = orbit.update.bind(orbit);
    orbit.update = (seconds) => { this.before(); const moved = update(seconds); this.after(); return moved; };
  }

  private away() { const { eye, orbit: { target } } = this; return Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z); }
  private put(from: number, to: number) {
    const { eye, orbit: { target } } = this, k = to / from;
    eye.x = target.x + (eye.x - target.x) * k; eye.y = target.y + (eye.y - target.y) * k; eye.z = target.z + (eye.z - target.z) * k;
  }

  /** The controls go on from where the camera would be without walls. */
  private before() {
    const now = this.away();
    if (Math.abs(now - this.shown) > 1e-6) this.wanted = now;   // something else moved it, such as a flight to a view
    else if (this.wanted > now) this.put(now, this.wanted);
    this.orbit.maxPolarAngle = lowest(this.orbit.target, this.eye, this.most);
  }

  private after() {
    const { eye, orbit: { target } } = this;
    let now = this.away();
    // Zooming in starts from where you see yourself, not from behind the wall.
    if (now < this.wanted - 1e-9) { const to = now * Math.min(1, this.shown / this.wanted); this.put(now, to); now = to; }
    this.wanted = now;
    for (const k of ['x', 'y', 'z'] as const) { const to = clamp(target[k], SUBJECT[k]); eye[k] += to - target[k]; target[k] = to; }
    this.shown = Math.min(now, space(target, { x: (eye.x - target.x) / now, y: (eye.y - target.y) / now, z: (eye.z - target.z) / now }));
    if (this.shown < now) this.put(now, this.shown);
  }
}
