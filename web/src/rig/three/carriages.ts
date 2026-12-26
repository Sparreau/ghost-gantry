// Linear rail carriages. The balls run in two loops, one each side of the rail: down the groove
// under load and back through the block. Loaded balls roll, so they go half as fast as the block.
import * as THREE from 'three/webgpu';
import type { Carriage, Rail, V3 } from '../structure.ts';
import { cross, dot, sub, unit } from '../math.ts';

const SIZES: Record<string, { rail: number; block: [number, number, number]; ball: number; groove: number; height: number }> = {
  MGN7: { rail: 7, block: [31, 17, 6.5], ball: 1.2, groove: 3, height: 5 },
  MGN9: { rail: 9, block: [41, 20, 8], ball: 1.588, groove: 4.1, height: 6.5 },
  MGN12: { rail: 12, block: [46, 27, 10], ball: 2.381, groove: 5.2, height: 8 },
  MGN15: { rail: 15, block: [59, 32, 12], ball: 3.175, groove: 6.6, height: 10 },
};
export const railSize = (size = 'MGN9') => SIZES[size.replace(/[A-Z]+$/, '')] ?? SIZES.MGN9;

export class CarriageBalls {
  readonly object: THREE.InstancedMesh;
  readonly center: V3;
  readonly along: V3;
  private readonly side: V3;
  private readonly perLoop: number;
  private readonly straight: number;
  private readonly turn: number;
  private readonly loop: number;
  private readonly out: number;
  private readonly offset: V3;
  private last = NaN;

  constructor(c: Carriage, rail: Rail, material: THREE.Material) {
    const s = railSize(c.size ?? rail.size), up = unit(rail.up);
    this.along = unit(sub(rail.end, rail.start));
    this.side = unit(cross(up, this.along));
    this.straight = s.block[0] - 9; this.turn = s.ball * 1.05;
    this.loop = 2 * this.straight + 2 * Math.PI * this.turn;
    this.perLoop = Math.floor(this.loop / (s.ball * 1.03));
    this.out = s.rail / 2 + s.ball * 0.18;
    // On the groove's line: measured from the rail's base, whichever side the center was given on.
    const base = dot(sub(c.center, rail.start), up), lift = s.groove - base, across2 = dot(sub(c.center, rail.start), this.side);
    this.center = [0, 1, 2].map((i) => c.center[i] + up[i] * lift - this.side[i] * across2) as V3;
    this.offset = this.center;
    this.object = new THREE.InstancedMesh(new THREE.SphereGeometry(s.ball / 2, 14, 10), material, this.perLoop * 2);
    this.object.name = `balls:${c.id}`; this.object.frustumCulled = false; this.object.castShadow = false; this.object.receiveShadow = true;
  }

  /** `travel`: how far the block has gone along its rail, in mm. */
  update(travel: number): void {
    if (Math.abs(travel - this.last) < 1e-4) return;
    this.last = travel;
    const { straight: L, turn: r, loop } = this, arc = Math.PI * r, A = this.along, S = this.side, m = this.object.instanceMatrix.array;
    const step = loop / this.perLoop;
    for (let k = 0, o = 0; k < 2; k++) {
      const sign = k ? 1 : -1;
      for (let i = 0; i < this.perLoop; i++, o += 16) {
        // Under load the balls fall back at half the block's speed, seen from the block.
        let s = (i * step + travel / 2) % loop; if (s < 0) s += loop;
        let x: number, y: number;
        if (s < L) { x = L / 2 - s; y = 0; }
        else if (s < L + arc) { const t = (s - L) / r; x = -L / 2 - r * Math.sin(t); y = r - r * Math.cos(t); }
        else if (s < 2 * L + arc) { x = -L / 2 + (s - L - arc); y = 2 * r; }
        else { const t = (s - 2 * L - arc) / r; x = L / 2 + r * Math.sin(t); y = r + r * Math.cos(t); }
        const w = sign * (this.out + y);
        m[o] = m[o + 5] = m[o + 10] = m[o + 15] = 1;
        m[o + 12] = this.offset[0] + A[0] * x + S[0] * w; m[o + 13] = this.offset[1] + A[1] * x + S[1] * w; m[o + 14] = this.offset[2] + A[2] * x + S[2] * w;
      }
    }
    this.object.instanceMatrix.needsUpdate = true;
  }
}
