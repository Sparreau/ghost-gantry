// From the simulator's state to where everything is: body transforms, belt paths, the angle of
// every shaft and wheel. No three.js here, so it can be tested on its own.
import { BeltPath } from './belt-path.ts';
import { across, add, applyInto, cross, dot, multiply, rigid, rotate, scale, sub, unapplyInto, unit, type Rigid } from './math.ts';
import { GT2, drivesOf, pitchRadius, problems, type Belt, type Corners, type Drives, type Structure, type V3, type Wheel } from './structure.ts';

/** The part of the simulator's state that moves things. */
export interface MotionState {
  /** Rotor angles in radians, by motor id. */
  motors: Record<string, number>;
  xyz: ArrayLike<number>;
  gantry: ArrayLike<number>;
  tap: number;
}

export interface BeltState {
  belt: Belt;
  path: BeltPath;
  /** The belt's plane in its body's axes: a point, and the two directions that are x and y in it. */
  origin: V3; u: V3; v: V3; normal: V3;
  /** How far the teeth are along from where the CAD has them, in mm. A loop goes round and round. An
   * open belt is held by its clamps, so there it's only `slip`, less whole teeth: 0 to 2 back. */
  travel: number;
  /** Open belts: how far the belt is ahead of its clamps at the motor's pulley, in mm. That's stretch,
   * a gantry that isn't flat, or a jumped tooth. Drawn at the clamps, so teeth stay in their grooves. */
  slip: number;
  /** Length in the CAD pose. */
  restLength: number;
  /** Loops only: tooth spacing as it fits this path, over the nominal spacing. A loop has a whole
   * number of teeth, whatever the CAD's wheel spacing works out to, and moves on one for one with
   * its wheels. 1 for open belts. */
  stretch: number;
  /** Per step of the path: the wheel, or -1 for a clamp. */
  wheels: Int32Array;
}

interface Shaft {
  id: string;
  /** Turned by a motor, a gear or a belt. `ratio` is this shaft's turn for one turn of the source. */
  source: { kind: 'motor'; motor: string; ratio: number } | { kind: 'belt'; belt: number; step: number; sign: number } | { kind: 'none' };
  angle: number;
}

interface LoopLink { belt: number; from: number; step: number; sign: number }

export class Kinematics {
  readonly structure: Structure;
  readonly bodyIndex = new Map<string, number>();
  /** Each body's move from where the CAD has it, in printer axes. */
  readonly bodies: Rigid[] = [];
  readonly belts: BeltState[] = [];
  /** Turn of each wheel from the CAD pose about its own axis, in radians, in structure order. */
  readonly wheelAngles: Float64Array;
  /** How far each planet gear's center has gone round its sun. */
  readonly orbitAngles: Float64Array;
  /** Turn of each motor's shaft on screen about its axis. */
  readonly motorAngles: Float64Array;
  /** +1 if a growing angle in the stream is right-handed about the motor's axis, else -1. */
  readonly motorSigns: Float64Array;
  /** Motor turns per mm of what it drives, worked out from the belts. 0 if no belt says. */
  readonly motorTurnsPerMm: Float64Array;
  /** Gap between where the frame says the nozzle is and where the rig put it, mm in Z. */
  heightError = 0;
  /** Current travel along each slide, for rails: x and y in mm from the CAD pose. */
  readonly slides = { x: 0, y: 0, tap: 0 };
  /** Fitted gantry plane: height at the middle, slopes, and leftover twist, in mm. */
  readonly plane = { height: 0, slopeX: 0, slopeY: 0, twist: 0 };

  private readonly shafts: Shaft[] = [];
  private readonly shaftOf: Int32Array;
  private readonly motorShaft: Int32Array;
  private readonly motorZero: Float64Array;
  private readonly loops: LoopLink[] = [];
  /** For each open belt, the pulley that a motor turns. */
  private readonly driven: LoopLink[] = [];
  private readonly wheelIndex = new Map<string, number>();
  private readonly wheelSign: Float64Array;
  private readonly wheelBelt: { belt: number; step: number; sign: number }[][];
  private readonly rest: Float64Array[] = [];
  private readonly mid: V3 = [0, 0, 0];
  private readonly half: [number, number] = [1, 1];
  private readonly restHeight: number;
  private readonly slideX: V3 = [1, 0, 0];
  private readonly slideY: V3 = [0, 1, 0];
  private readonly restCorners: Corners;
  private aligned = false;
  /** Heights at the structure's corners, worked out from those in the stream. */
  private readonly heights: Corners = [0, 0, 0, 0];
  private measured: [number, number][] | null = null;

  constructor(structure: Structure) {
    const bad = problems(structure);
    if (bad.length) throw new Error(`Structure "${structure.printer}" can't be used:\n- ${bad.join('\n- ')}`);
    this.structure = structure;
    const S = structure;
    S.bodies.forEach((b, i) => { this.bodyIndex.set(b.id, i); this.bodies.push(rigid()); });
    S.wheels.forEach((w, i) => this.wheelIndex.set(w.id, i));
    this.wheelAngles = new Float64Array(S.wheels.length);
    this.orbitAngles = new Float64Array(S.wheels.length);
    this.wheelSign = new Float64Array(S.wheels.length).fill(1);
    this.wheelBelt = S.wheels.map(() => []);
    this.motorAngles = new Float64Array(S.motors.length);
    this.motorSigns = new Float64Array(S.motors.length);
    this.motorTurnsPerMm = new Float64Array(S.motors.length);
    this.motorZero = new Float64Array(S.motors.length);
    this.shaftOf = new Int32Array(S.wheels.length).fill(-1);
    this.motorShaft = new Int32Array(S.motors.length).fill(-1);
    this.restCorners = S.pose.gantry ?? [S.pose.xyz[2], S.pose.xyz[2], S.pose.xyz[2], S.pose.xyz[2]];
    this.restHeight = this.restCorners.reduce((a, h) => a + h, 0) / 4;
    for (const c of S.corners) for (let k = 0; k < 3; k++) this.mid[k] += c.at[k] / 4;
    this.half = [
      (S.corners[2].at[0] + S.corners[3].at[0] - S.corners[0].at[0] - S.corners[1].at[0]) / 4,
      (S.corners[1].at[1] + S.corners[2].at[1] - S.corners[0].at[1] - S.corners[3].at[1]) / 4,
    ];
    for (const b of S.bodies) if (b.motion.type === 'slide') {
      if (b.motion.by === 'x') this.slideX = unit(b.motion.axis);
      if (b.motion.by === 'y') this.slideY = unit(b.motion.axis);
    }

    for (const belt of S.belts) this.addBelt(belt);
    this.solveBelts();
    for (const b of this.belts) {
      b.restLength = b.path.length;
      const pitch = b.belt.pitch ?? GT2.pitch;
      if (b.path.closed) b.stretch = b.restLength / (Math.round(b.restLength / pitch) * pitch);
      this.rest.push(Float64Array.from(b.path.touches, (_, i) => b.path.phase(i)));
    }
    this.connectShafts();
  }

  /** Where the simulator measures its corner heights, as nozzle positions, from its `hello`. Without
   * this they're taken to be at the structure's own corners. */
  setCorners(at: [number, number][] | null | undefined): void { this.measured = at?.length === 4 ? at : null; }

  /** Clear the tooth alignment. Call when the simulator restarts and motor angles begin again. */
  reset(): void { this.aligned = false; }

  body(id: string): Rigid { return this.bodies[this.bodyIndex.get(id)!]; }
  wheel(id: string): number { return this.wheelIndex.get(id) ?? -1; }

  /** The frame for the CAD's own pose, handy for tests and before the first frame arrives. */
  restState(): MotionState {
    const motors: Record<string, number> = {};
    for (const m of this.structure.motors) motors[m.id] = 0;
    return { motors, xyz: this.structure.pose.xyz, gantry: this.restCorners, tap: this.structure.pose.tap ?? 0 };
  }

  update(state: MotionState): void {
    this.solveBodies(state);
    this.solveBelts();
    this.solveShafts(state);
  }

  // Bodies.

  private solveBodies(state: MotionState): void {
    const S = this.structure, h = this.heights, p = this.plane;
    if (this.measured) {
      const [lo, , hi] = this.measured, g = state.gantry;
      S.corners.forEach((c, i) => {
        const u = (c.at[0] - lo[0]) / (hi[0] - lo[0]), v = (c.at[1] - lo[1]) / (hi[1] - lo[1]);
        const left = g[0] + (g[1] - g[0]) * v, right = g[3] + (g[2] - g[3]) * v;
        h[i] = left + (right - left) * u;
      });
    } else for (let i = 0; i < 4; i++) h[i] = state.gantry[i];
    // Least squares plane through four corners of a rectangle, less the CAD pose.
    const d0 = h[0] - this.restCorners[0], d1 = h[1] - this.restCorners[1], d2 = h[2] - this.restCorners[2], d3 = h[3] - this.restCorners[3];
    p.height = (d0 + d1 + d2 + d3) / 4;
    p.slopeX = (d2 + d3 - d0 - d1) / 4 / this.half[0];
    p.slopeY = (d1 + d2 - d0 - d3) / 4 / this.half[1];
    p.twist = (d0 - d1 + d2 - d3) / 4;
    this.slides.tap = state.tap - (S.pose.tap ?? 0);

    // The slides follow the gantry's own axes. When it's tilted, the nozzle hangs a little to one
    // side, so nudge them until the nozzle is where the simulator says.
    let dx = state.xyz[0] - S.pose.xyz[0], dy = state.xyz[1] - S.pose.xyz[1];
    for (let i = 0; i < 3; i++) {
      this.slides.x = dx; this.slides.y = dy;
      this.placeBodies(h);
      applyInto(this.body(S.nozzle.body), S.nozzle.at, POINT);
      const ex = state.xyz[0] - POINT[0], ey = state.xyz[1] - POINT[1];
      if (Math.abs(ex) + Math.abs(ey) < 1e-7) break;
      dx += ex; dy += ey;
    }
    this.heightError = state.xyz[2] - POINT[2];
  }

  private placeBodies(h: ArrayLike<number>): void {
    const S = this.structure, p = this.plane;
    for (let i = 0; i < S.bodies.length; i++) {
      const b = S.bodies[i], m = b.motion, out = this.bodies[i];
      LOCAL.fill(0); LOCAL[0] = LOCAL[4] = LOCAL[8] = 1;
      if (m.type === 'gantry') {
        // Tilt with no turn about Z. The last row is what sets heights, so corners come out exact.
        const nx = -p.slopeX, ny = -p.slopeY, nz = Math.sqrt(1 - nx * nx - ny * ny), k = 1 / (1 + nz);
        LOCAL[0] = 1 - nx * nx * k; LOCAL[1] = -nx * ny * k; LOCAL[2] = nx;
        LOCAL[3] = -nx * ny * k; LOCAL[4] = 1 - ny * ny * k; LOCAL[5] = ny;
        LOCAL[6] = -nx; LOCAL[7] = -ny; LOCAL[8] = nz;
        this.pivot(this.mid, 0, 0, p.height);
      } else if (m.type === 'corner') {
        const c = S.corners.findIndex((q) => q.id === m.corner);
        LOCAL[11] = h[c] - this.restCorners[c];
      } else if (m.type === 'slide') {
        const a = m.by === 'x' ? this.slideX : m.by === 'y' ? this.slideY : unit(m.axis);
        const d = this.slides[m.by];
        if (m.by === 'y' && p.twist !== 0) {
          // The beam hangs between the two Y rails. On a twisted gantry they're at different
          // heights here, so it rolls.
          const v = (S.nozzle.at[1] + d - this.mid[1]) / this.half[1];
          const roll = Math.atan((p.twist * v) / this.half[0]);
          const c = Math.cos(roll), s = Math.sin(roll);
          LOCAL[0] = c; LOCAL[2] = -s; LOCAL[6] = s; LOCAL[8] = c;
          this.pivot([this.mid[0], S.nozzle.at[1], this.mid[2]], 0, 0, 0);
        }
        LOCAL[9] += a[0] * d; LOCAL[10] += a[1] * d; LOCAL[11] += a[2] * d;
      }
      if (b.parent) multiply(this.bodies[this.bodyIndex.get(b.parent)!], LOCAL, out);
      else out.set(LOCAL);
    }
  }

  /** Makes LOCAL turn about a point, then shift. */
  private pivot(c: V3, x: number, y: number, z: number): void {
    const r = rotate(LOCAL, c);
    LOCAL[9] = c[0] - r[0] + x; LOCAL[10] = c[1] - r[1] + y; LOCAL[11] = c[2] - r[2] + z;
  }

  // Belts.

  private addBelt(belt: Belt): void {
    const S = this.structure;
    const [u, v] = across(belt.normal);
    const normal = unit(belt.normal);
    const closed = !('anchor' in belt.path[0]);
    const wheels = new Int32Array(belt.path.length).fill(-1);
    let sum = 0;
    const radii = belt.path.map((p, i) => {
      if ('anchor' in p) { sum += dot(p.anchor.at, normal); return 0; }
      const w = this.wheelIndex.get(p.wheel)!;
      wheels[i] = w;
      sum += dot(S.wheels[w].center, normal);
      const left = (belt.teeth_side === 'left') === (p.contact === 'teeth');
      const sign = Math.sign(dot(unit(S.wheels[w].axis), normal));
      this.wheelBelt[w].push({ belt: this.belts.length, step: i, sign });
      return pitchRadius(belt, S.wheels[w], p.contact) * (left ? 1 : -1);
    });
    const state: BeltState = {
      belt, path: new BeltPath(radii, closed), origin: scale(normal, sum / belt.path.length), u, v, normal, travel: 0, slip: 0, restLength: 0, stretch: 1, wheels,
    };
    this.belts.push(state);
  }

  private solveBelts(): void {
    const S = this.structure;
    for (const b of this.belts) {
      const home = this.body(b.belt.body);
      b.belt.path.forEach((p, i) => {
        const body = 'anchor' in p ? p.anchor.body : S.wheels[b.wheels[i]].body;
        const at = 'anchor' in p ? p.anchor.at : S.wheels[b.wheels[i]].center;
        const t = b.path.touches[i];
        let q: V3 = at;
        if (body !== b.belt.body) q = unapplyInto(home, applyInto(this.body(body), at, POINT), POINT);
        t.x = dot(q, b.u); t.y = dot(q, b.v);
      });
      b.path.solve();
    }
  }

  /** Turn of a wheel about its own axis since the CAD pose, going by the belt over it. */
  private byBelt(belt: number, step: number, sign: number, slip = 0): number {
    const b = this.belts[belt];
    return (sign * (slip - (b.path.phase(step) - this.rest[belt][step]))) / b.path.touches[step].r;
  }

  // Shafts, loops and gears.

  private connectShafts(): void {
    const S = this.structure;
    const byName = new Map<string, number>();
    const shaft = (id: string) => {
      let i = byName.get(id);
      if (i === undefined) { i = this.shafts.length; byName.set(id, i); this.shafts.push({ id, source: { kind: 'none' }, angle: 0 }); }
      return i;
    };
    S.motors.forEach((m, i) => { this.motorShaft[i] = shaft(m.id); });
    S.wheels.forEach((w, i) => {
      this.shaftOf[i] = shaft(w.shaft ?? `wheel:${w.id}`);
      // A wheel may face the other way along the same shaft as its neighbors.
      const first = S.motors.find((m) => m.id === w.shaft)?.axis ?? S.wheels.find((q) => q.shaft && q.shaft === w.shaft)?.axis ?? w.axis;
      this.wheelSign[i] = Math.sign(dot(unit(w.axis), unit(first)));
    });

    // Which shafts turn which: loops and gears both hold a fixed ratio.
    const links: { a: number; b: number; ratio: number }[] = [];
    this.belts.forEach((b, bi) => {
      if (!b.path.closed) return;
      const driver = b.wheels.findIndex((w) => S.motors.some((m) => m.id === S.wheels[w].shaft));
      const base = driver < 0 ? 0 : driver;
      const w0 = b.wheels[base], s0 = Math.sign(dot(unit(S.wheels[w0].axis), b.normal));
      this.loops.push({ belt: bi, from: w0, step: base, sign: s0 });
      b.wheels.forEach((w, i) => {
        if (i === base) return;
        const s = Math.sign(dot(unit(S.wheels[w].axis), b.normal));
        const ratio = (b.path.touches[base].r / b.path.touches[i].r) * s * s0 * this.wheelSign[w] * this.wheelSign[w0];
        links.push({ a: this.shaftOf[w0], b: this.shaftOf[w], ratio });
      });
    });
    S.wheels.forEach((w, i) => {
      const gear = (other: number, ratio: number) => {
        const s = Math.sign(dot(unit(w.axis), unit(S.wheels[other].axis)));
        links.push({ a: this.shaftOf[other], b: this.shaftOf[i], ratio: ratio * s * this.wheelSign[i] * this.wheelSign[other] });
      };
      if (w.meshes_with) {
        const o = this.wheelIndex.get(w.meshes_with)!, q = S.wheels[o];
        gear(o, ((w.internal || q.internal ? 1 : -1) * q.teeth!) / w.teeth!);
      }
      if (w.filament) {
        const o = this.wheelIndex.get(w.filament.pushed_by)!;
        gear(o, -(w.filament.per_turn ?? 2 * Math.PI * S.wheels[o].radius!) / (2 * Math.PI) / w.radius!);
      }
      if (w.planet) {
        const o = this.wheelIndex.get(w.planet.sun)!, sun = S.wheels[o].teeth!, ring = w.planet.ring_teeth;
        const carrier = sun / (sun + ring);
        gear(o, carrier * (1 - ring / w.teeth!));
        links.push({ a: this.shaftOf[o], b: shaft(w.planet.carrier), ratio: carrier * this.wheelSign[o] });
      }
    });

    // Spread out from the motors.
    const done = new Map<number, { motor: number; ratio: number }>();
    const spread = (start: number, motor: number) => {
      const queue: [number, number][] = [[start, 1]];
      while (queue.length) {
        const [at, ratio] = queue.shift()!;
        if (done.has(at)) continue;
        done.set(at, { motor, ratio });
        this.shafts[at].source = { kind: 'motor', motor: S.motors[motor].id, ratio };
        for (const l of links) {
          if (l.a === at) queue.push([l.b, ratio * l.ratio]);
          else if (l.b === at) queue.push([l.a, ratio / l.ratio]);
        }
      }
    };
    S.motors.forEach((_, i) => spread(this.motorShaft[i], i));

    // Shafts no motor reaches are turned by the open belt that runs over them.
    S.wheels.forEach((_, i) => {
      const s = this.shafts[this.shaftOf[i]];
      const open = this.wheelBelt[i].find((u) => !this.belts[u.belt].path.closed);
      if (s.source.kind === 'none' && open) s.source = { kind: 'belt', belt: open.belt, step: open.step, sign: open.sign * this.wheelSign[i] };
    });
    // And what those shafts turn in their turn, by gear or loop.
    for (let again = true; again;) {
      again = false;
      for (const l of links) for (const [a, b, r] of [[l.a, l.b, l.ratio], [l.b, l.a, 1 / l.ratio]] as const) {
        const src = this.shafts[a].source, dst = this.shafts[b];
        if (dst.source.kind === 'none' && src.kind === 'belt') {
          this.followers.push({ shaft: b, from: a, ratio: r });
          dst.source = { ...src }; again = true;
        }
      }
    }
    for (const f of this.followers) this.shafts[f.shaft].source = { kind: 'none' };

    this.belts.forEach((b, belt) => {
      if (b.path.closed) return;
      const step = b.wheels.findIndex((w) => w >= 0 && this.shafts[this.shaftOf[w]].source.kind === 'motor');
      if (step >= 0) this.driven.push({ belt, from: b.wheels[step], step, sign: Math.sign(dot(unit(S.wheels[b.wheels[step]].axis), b.normal)) });
    });

    // Which way each motor turns, found by moving what it drives by 1 mm. For Z that's all four
    // corners: one alone twists the gantry, and the belt's clamp doesn't follow all the way.
    S.motors.forEach((m, i) => {
      const drives = drivesOf(m);
      this.motorSigns[i] = m.turns ?? 1;
      if (!drives || drives === 'extruder') return;
      const rest = this.restState();
      this.update0(drives[0] === 'z' ? { ...rest, gantry: Array.from(rest.gantry, (h) => h + 1) } : nudge(rest, drives, 1));
      for (let w = 0; w < S.wheels.length; w++) {
        const d = done.get(this.shaftOf[w]);
        const open = this.wheelBelt[w].find((u) => !this.belts[u.belt].path.closed);
        if (!d || d.motor !== i || !open) continue;
        const turn = (this.byBelt(open.belt, open.step, open.sign) * this.wheelSign[w]) / d.ratio;
        if (!m.turns) this.motorSigns[i] = Math.sign(turn) || 1;
        this.motorTurnsPerMm[i] = Math.abs(turn) / (2 * Math.PI);
        break;
      }
    });
    this.update0(this.restState());
  }
  private readonly followers: { shaft: number; from: number; ratio: number }[] = [];

  private update0(state: MotionState): void { this.solveBodies(state); this.solveBelts(); }

  private solveShafts(state: MotionState): void {
    const S = this.structure;
    if (!this.aligned) this.align(state);
    for (let i = 0; i < S.motors.length; i++) {
      const a = (state.motors[S.motors[i].id] ?? 0) * this.motorSigns[i] + this.motorZero[i];
      this.motorAngles[i] = a;
      this.shafts[this.motorShaft[i]].angle = a;
    }
    for (const s of this.shafts) if (s.source.kind === 'motor') s.angle = this.motorAngles[this.motorIds.get(s.source.motor)!] * s.source.ratio;
    for (const l of this.driven) {
      const b = this.belts[l.belt], pitch = b.belt.pitch ?? GT2.pitch, a = this.shafts[this.shaftOf[l.from]].angle * this.wheelSign[l.from];
      b.slip = a * l.sign * b.path.touches[l.step].r + (b.path.phase(l.step) - this.rest[l.belt][l.step]);
      // One tooth looks like the next, so keep near the clamp, and jump a tooth only when it's due.
      let t = b.slip - pitch * Math.round((b.slip - b.travel) / pitch);
      if (t > pitch * 0.05 || t < -pitch * 2) t -= pitch * Math.round(t / pitch + 1);
      b.travel = t;
    }
    for (const s of this.shafts) if (s.source.kind === 'belt') s.angle = this.byBelt(s.source.belt, s.source.step, s.source.sign, this.belts[s.source.belt].slip);
    for (const f of this.followers) this.shafts[f.shaft].angle = this.shafts[f.from].angle * f.ratio;
    for (let i = 0; i < S.wheels.length; i++) this.wheelAngles[i] = this.shafts[this.shaftOf[i]].angle * this.wheelSign[i];
    for (const l of this.loops) {
      const b = this.belts[l.belt];
      b.travel = (this.wheelAngles[l.from] * l.sign * b.path.touches[l.step].r + (b.path.phase(l.step) - this.rest[l.belt][l.step])) * b.stretch;
    }
    for (const [w, sh] of this.orbits) this.orbitAngles[w] = this.shafts[sh].angle * this.orbitSign.get(w)!;
  }

  /** Lines the motors up with their belts once, so teeth sit in grooves. After that each follows
   * its own numbers, and stretch or a skipped step shows up as a real difference. */
  private align(state: MotionState): void {
    const S = this.structure;
    this.motorIds.clear(); this.orbits.length = 0;
    S.motors.forEach((m, i) => {
      this.motorIds.set(m.id, i);
      this.motorZero[i] = 0;
      for (let w = 0; w < S.wheels.length; w++) {
        const src = this.shafts[this.shaftOf[w]].source;
        const open = this.wheelBelt[w].find((u) => !this.belts[u.belt].path.closed);
        if (src.kind !== 'motor' || src.motor !== m.id || !open) continue;
        const turn = (this.byBelt(open.belt, open.step, open.sign) * this.wheelSign[w]) / src.ratio;
        this.motorZero[i] = turn - (state.motors[m.id] ?? 0) * this.motorSigns[i];
        break;
      }
    });
    S.wheels.forEach((w, i) => {
      if (!w.planet) return;
      const sun = this.wheelIndex.get(w.planet.sun)!;
      const sh = this.shafts.findIndex((q) => q.id === w.planet!.carrier);
      this.orbits.push([i, sh]);
      this.orbitSign.set(i, Math.sign(dot(unit(w.axis), unit(S.wheels[sun].axis))) * this.wheelSign[sun]);
    });
    this.aligned = true;
  }
  private readonly motorIds = new Map<string, number>();
  private readonly orbits: [number, number][] = [];
  private readonly orbitSign = new Map<number, number>();

  /** Difference between a motor pulley's angle and where its belt's clamps say it should be, in mm
   * of belt: stretch, or steps lost since the page connected. 0 for wheels only a belt turns. */
  mismatch(wheel: number): number {
    const use = this.wheelBelt[wheel].find((u) => !this.belts[u.belt].path.closed);
    if (!use || this.shafts[this.shaftOf[wheel]].source.kind !== 'motor') return 0;
    return (this.wheelAngles[wheel] - this.byBelt(use.belt, use.step, use.sign)) * Math.abs(this.belts[use.belt].path.touches[use.step].r);
  }

  /** Speed of the belt over a wheel as it moves, for tests: mm of belt per radian. */
  beltRadius(wheel: number): number {
    const use = this.wheelBelt[wheel][0];
    return use ? Math.abs(this.belts[use.belt].path.touches[use.step].r) : 0;
  }

  /** Which shaft turns this wheel and what turns that, in words. */
  explain(wheel: number): string {
    const s = this.shafts[this.shaftOf[wheel]].source;
    if (s.kind === 'motor') return `${s.motor} at ${s.ratio.toFixed(4)}`;
    if (s.kind === 'belt') return `belt ${this.belts[s.belt].belt.id}`;
    return this.followers.some((f) => f.shaft === this.shaftOf[wheel]) ? 'a shaft turned by a belt' : 'nothing';
  }

  /** World position of a wheel's center. */
  wheelCenter(i: number, out: V3 = [0, 0, 0]): V3 {
    const w: Wheel = this.structure.wheels[i];
    return applyInto(this.body(w.body), w.center, out);
  }
}

/** The state after what a motor drives has moved by `mm`. */
export function nudge(s: MotionState, drives: Drives, mm: number): MotionState {
  const xyz = Array.from(s.xyz), gantry = Array.from(s.gantry);
  if (drives === 'x+y') { xyz[0] += mm / 2; xyz[1] += mm / 2; }
  else if (drives === 'x-y') { xyz[0] += mm / 2; xyz[1] -= mm / 2; }
  else if (drives[0] === 'z') gantry[Number(drives[1])] += mm;
  return { ...s, xyz, gantry };
}

const LOCAL = rigid();
const POINT: V3 = [0, 0, 0];
export { add, cross, sub };
