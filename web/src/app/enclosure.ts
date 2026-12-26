// The panels and doors around the printer, and how its assemblies come apart. Everything here only
// says where a part goes, as a move from its place in the CAD model; `Batches` draws it there.
import * as THREE from 'three/webgpu';
import type { Part } from '../model/types';
import type { Batches } from './batches';

export type EnclosureState = 'closed' | 'open' | 'off';

/** One thing that moves as a whole. */
interface Piece {
  parts: Part[];
  /** Where it goes when the printer comes apart, in meters: X right, Y up, Z front. */
  apart: THREE.Vector3;
  /** Panels only: which way it leaves when the enclosure comes off. */
  off?: THREE.Vector3;
  /** Doors only: the hinge line, and which way it swings. */
  hinge?: { x: number; z: number; turn: number };
  /** Panels only: is it taken off by "Panels off", or only when the printer lies on its back? */
  when?: 'off' | 'tipped';
  gone: number;
  /** Things the rig draws that go along, such as the screen's picture, and where they belong in mm. */
  riders?: { object: THREE.Object3D; home: THREE.Vector3 }[];
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Enclosure {
  private pieces: Piece[] = [];
  /** 0 to 1, moving toward what was asked for. */
  private now = { open: 0, off: 0, tipped: 0 };
  private want = { open: 0, off: 0, tipped: 0 };
  apart = 0;
  state: EnclosureState = 'closed';
  /** Shows or hides one part. The page has more than one reason to hide something. */
  hide: (part: Part, hidden: boolean) => void = () => {};

  /** `parts` with their centers in the printer's own meters (Y up). */
  constructor(parts: Part[], private batches: Batches) {
    const taken = new Set<Part>();
    const piece = (test: (p: Part) => boolean, rest: Omit<Piece, 'parts' | 'gone'>) => {
      const list = parts.filter((p) => !taken.has(p) && test(p)); list.forEach((p) => taken.add(p));
      if (list.length) this.pieces.push({ parts: list, gone: -1, ...rest });
    };
    const inGroup = (g: string) => (p: Part) => p.group.includes(`/${g}`);
    const panels = inGroup('frame/panels');
    const onDoor = (p: Part) => /^(Front Door|Door Handle|3x6mm Magnet)/.test(p.name) || (/^VHB/.test(p.name) && p.center.z > 0.041);
    const flat = (p: Part) => /^(Front Door)/.test(p.name);
    const doors = parts.filter((p) => panels(p) && flat(p));
    const split = doors.length ? doors.reduce((n, p) => n + p.center.x, 0) / doors.length : 0;
    const edge = (side: number) => Math.max(...doors.map((p) => side * (p.center.x + (side * p.size.x) / 2)));
    const front = doors.length ? Math.max(...doors.map((p) => p.center.z)) : 0;
    for (const side of [-1, 1]) piece((p) => panels(p) && onDoor(p) && Math.sign(p.center.x - split) === side,
      { apart: V(side * 0.10, 0, 0.26), off: V(side * 0.05, 0, 0.12), when: 'off', hinge: { x: side * edge(side) + side * 0.004, z: front + 0.006, turn: side } });
    piece((p) => panels(p) && /^door_hinge/.test(p.name) && p.center.x < split, { apart: V(-0.04, 0, 0.16), off: V(-0.05, 0, 0.12), when: 'off' });
    piece((p) => panels(p) && /^door_hinge/.test(p.name), { apart: V(0.04, 0, 0.16), off: V(0.05, 0, 0.12), when: 'off' });

    const all = new THREE.Box3(); for (const p of parts) if (panels(p)) all.union(new THREE.Box3().setFromCenterAndSize(p.center, p.size));
    const thin = 0.015;
    const near = (get: (v: THREE.Vector3) => number, edgeAt: number) => (p: Part) => panels(p) && Math.abs(get(p.center) - edgeAt) < thin;
    piece((p) => near((v) => v.y, all.max.y)(p), { apart: V(0, 0.13, 0), off: V(0, 0.10, 0), when: 'off' });
    piece((p) => near((v) => v.x, all.min.x)(p), { apart: V(-0.24, 0, 0), off: V(-0.10, 0, 0), when: 'off' });
    piece((p) => near((v) => v.x, all.max.x)(p), { apart: V(0.24, 0, 0), off: V(0.10, 0, 0), when: 'off' });
    piece((p) => near((v) => v.z, all.min.z)(p), { apart: V(0, 0, -0.16), });
    piece((p) => panels(p) && p.center.y < -0.105, { apart: V(0, -0.21, 0), off: V(0, -0.12, 0), when: 'tipped' });
    piece(inGroup('frame/exhaust'), { apart: V(0, 0, -0.24) });
    piece(inGroup('frame/spool_holder'), { apart: V(0, 0.02, -0.28) });
    piece(inGroup('frame/electronics'), { apart: V(0, -0.12, 0) });
    const skirt = inGroup('frame/skirt');
    piece((p) => skirt(p) && p.center.z > 0.0, { apart: V(0, -0.03, 0.17) });
    piece((p) => skirt(p) && p.center.z < -0.41, { apart: V(0, -0.03, -0.20) });
    piece((p) => skirt(p) && p.center.x < 0, { apart: V(-0.17, -0.03, 0) });
    piece((p) => skirt(p) && p.center.x > 0.33, { apart: V(0.17, -0.03, 0) });
    this.settle();
  }

  set(state: EnclosureState, tipped: boolean) { this.state = state; this.want = { open: state === 'open' ? 1 : 0, off: state === 'off' ? 1 : 0, tipped: tipped ? 1 : 0 }; }
  /** How far the printer has been tipped onto its back, 0 to 1. */
  get tipped() { return ease(this.now.tipped); }
  /** How much of the clear panels is still there, 0 to 1. */
  get clear() { return 1 - this.now.off; }
  /** Every panel and door is in its place. */
  get shut() { return !this.now.open && !this.now.off && !this.now.tipped && !this.apart; }
  jump() { this.now = { ...this.want }; this.settle(); }

  setApart(k: number) { if (k !== this.apart) { this.apart = k; this.settle(); } }

  /** Moves things along by `dt` seconds. True while anything moves. */
  update(dt: number) {
    let moving = false;
    for (const k of ['open', 'off', 'tipped'] as const) {
      const d = this.want[k] - this.now[k]; if (!d) continue;
      this.now[k] += Math.sign(d) * Math.min(Math.abs(d), dt / (k === 'tipped' ? 1.1 : 0.75)); moving = true;
    }
    if (moving) this.settle();
    return moving;
  }

  private settle() {
    const m = new THREE.Matrix4(), r = new THREE.Matrix4(), v = new THREE.Vector3();
    for (const p of this.pieces) {
      const gone = p.when ? this.now[p.when] : 0, swing = p.hinge ? ease(this.now.open) * 1.78 * p.hinge.turn : 0;
      const at = v.copy(p.apart).multiplyScalar(ease(Math.min(1, this.apart))); if (p.off) at.addScaledVector(p.off, ease(gone));
      m.makeTranslation(at.x, at.y, at.z);
      if (swing && p.hinge) m.multiply(r.makeTranslation(p.hinge.x, 0, p.hinge.z)).multiply(r.makeRotationY(swing)).multiply(r.makeTranslation(-p.hinge.x, 0, -p.hinge.z));
      const still = at.lengthSq() < 1e-12 && !swing;
      for (const part of p.parts) for (const mesh of part.meshes) this.batches.move(mesh, still ? null : m);
      if ((gone >= 1) !== (p.gone >= 1) || p.gone < 0) for (const part of p.parts) this.hide(part, gone >= 1);
      p.gone = gone;
      for (const r of p.riders ?? []) r.object.position.set(r.home.x + at.x * 1000, r.home.y - at.z * 1000, r.home.z + at.y * 1000);
    }
  }

  /** Takes something the rig draws along with the assembly closest to it. `at` is its middle, like a part's. */
  attach(object: THREE.Object3D, at: THREE.Vector3) {
    let best: Piece | null = null, least = Infinity;
    for (const p of this.pieces) for (const part of p.parts) { const d = part.center.distanceToSquared(at); if (d < least) { least = d; best = p; } }
    if (best) (best.riders ??= []).push({ object, home: object.position.clone() });
  }

  /** Where a part's assembly goes when the printer comes apart, or null if it stays. */
  pieceOf(part: Part) { return this.pieces.find((p) => p.parts.includes(part)) ?? null; }
}
