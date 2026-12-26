// Builds meshes from rings and profiles. Each vertex can carry a second position and normal, its
// "blurred" shape: where that bit of surface is on average when the part spins too fast to follow.
import * as THREE from 'three/webgpu';

export type Point2 = [number, number];

export class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly mpos: number[] = [];
  private readonly mnor: number[] = [];
  private readonly idx: number[] = [];
  private morphs = false;

  get count() { return this.pos.length / 3; }

  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, blur?: [number, number, number, number, number, number]): number {
    this.pos.push(x, y, z); this.nor.push(nx, ny, nz);
    if (blur) { this.mpos.push(blur[0], blur[1], blur[2]); this.mnor.push(blur[3], blur[4], blur[5]); this.morphs = true; }
    else { this.mpos.push(x, y, z); this.mnor.push(nx, ny, nz); }
    return this.count - 1;
  }
  triangle(a: number, b: number, c: number) { this.idx.push(a, b, c); }
  quad(a: number, b: number, c: number, d: number) { this.idx.push(a, b, c, a, c, d); }

  /** Turns a line of [radius, z] points about Z. Outside is on the right going along it: draw an
   * outer wall from top to bottom... with `flat` corners sharper than 30 degrees staying sharp. */
  lathe(profile: Point2[], segments = 48, closed = false): this {
    const n = profile.length, m = closed ? n : n - 1;
    const dir = (i: number): Point2 => {
      const a = profile[i % n], b = profile[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
    };
    for (let i = 0; i < m; i++) {
      const a = profile[i], b = profile[(i + 1) % n], d = dir(i);
      const blend = (e: Point2 | null): Point2 => {
        if (!e || d[0] * e[0] + d[1] * e[1] < 0.86) return [d[1], -d[0]];
        const x = d[1] + e[1], y = -(d[0] + e[0]), l = Math.hypot(x, y);
        return [x / l, y / l];
      };
      const na = blend(i > 0 ? dir(i - 1) : closed ? dir(n - 1) : null), nb = blend(i + 1 < m ? dir(i + 1) : closed ? dir(0) : null);
      const first = this.count;
      for (let k = 0; k <= segments; k++) {
        const t = (k / segments) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
        this.vertex(a[0] * c, a[0] * s, a[1], na[0] * c, na[0] * s, na[1]);
        this.vertex(b[0] * c, b[0] * s, b[1], nb[0] * c, nb[0] * s, nb[1]);
      }
      for (let k = 0; k < segments; k++) {
        const o = first + k * 2;
        if (a[0] > 1e-9) this.triangle(o, o + 2, o + 1);
        if (b[0] > 1e-9) this.triangle(o + 1, o + 2, o + 3);
      }
    }
    return this;
  }

  /** An extruded outline from z0 to z1, with a hole of radius `bore`. `blurRadius` is what the
   * outline averages to when it spins; `facing` 1 for teeth outside, -1 for a ring gear. */
  toothed(outline: Point2[], z0: number, z1: number, bore: number, blurRadius: number, facing = 1): this {
    const n = outline.length;
    const normal = (i: number): Point2 => {
      const a = outline[(i + n - 1) % n], b = outline[(i + 1) % n], x = b[1] - a[1], y = a[0] - b[0], l = Math.hypot(x, y) || 1;
      return [(x / l) * facing, (y / l) * facing];
    };
    const wall = this.count;
    for (let i = 0; i <= n; i++) {
      const p = outline[i % n], q = normal(i % n), r = Math.hypot(p[0], p[1]) || 1, ux = p[0] / r, uy = p[1] / r;
      for (const z of [z0, z1]) this.vertex(p[0], p[1], z, q[0], q[1], 0, [ux * blurRadius, uy * blurRadius, z, ux * facing, uy * facing, 0]);
    }
    for (let i = 0; i < n; i++) {
      const o = wall + i * 2;
      if (facing > 0) this.quad(o, o + 2, o + 3, o + 1); else this.quad(o, o + 1, o + 3, o + 2);
    }
    for (const [z, up] of [[z0, -1], [z1, 1]] as const) {
      const o = this.count;
      for (let i = 0; i <= n; i++) {
        const p = outline[i % n], r = Math.hypot(p[0], p[1]) || 1, ux = p[0] / r, uy = p[1] / r;
        this.vertex(p[0], p[1], z, 0, 0, up, [ux * blurRadius, uy * blurRadius, z, 0, 0, up]);
        this.vertex(ux * bore, uy * bore, z, 0, 0, up);
      }
      for (let i = 0; i < n; i++) {
        const q = o + i * 2;
        if (up * facing > 0) this.quad(q + 1, q, q + 2, q + 3); else this.quad(q, q + 1, q + 3, q + 2);
      }
    }
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    if (this.morphs) {
      g.morphAttributes.position = [new THREE.Float32BufferAttribute(this.mpos, 3)];
      g.morphAttributes.normal = [new THREE.Float32BufferAttribute(this.mnor, 3)];
    }
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** A box with its edges cut at 45 degrees, centered on the origin. */
export function chamferBox(x: number, y: number, z: number, c = 0.6): THREE.BufferGeometry {
  const h = [x / 2, y / 2, z / 2], pos: number[] = [], nor: number[] = [];
  const cut = Math.min(c, ...h.map((v) => v * 0.98));
  const face = (points: number[][]) => {
    const [a, b, d] = points, u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const mid = [0, 1, 2].map((k) => points.reduce((s, p) => s + p[k], 0));
    if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) { points.reverse(); n = n.map((q) => -q); }
    const l = Math.hypot(...n);
    for (let i = 1; i + 1 < points.length; i++) for (const p of [points[0], points[i], points[i + 1]]) { pos.push(...p); nor.push(n[0] / l, n[1] / l, n[2] / l); }
  };
  const p = (axis: number, s: number[], full: number) => { const q = [0, 1, 2].map((k) => s[k] * (k === full ? h[k] : h[k] - cut)); void axis; return q; };
  const S = [-1, 1];
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3, d = (a + 2) % 3;
    for (const s of S) {
      const at = (sb: number, sd: number) => { const q = [0, 0, 0]; q[a] = s; q[b] = sb; q[d] = sd; return p(a, q, a); };
      face([at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)]);
    }
    // Edges along axis a.
    for (const sb of S) for (const sd of S) {
      const at = (sa: number, full: number) => { const q = [0, 0, 0]; q[a] = sa; q[b] = sb; q[d] = sd; return p(a, q, full); };
      face([at(-1, b), at(1, b), at(1, d), at(-1, d)]);
    }
  }
  for (const sx of S) for (const sy of S) for (const sz of S) face([0, 1, 2].map((k) => p(0, [sx, sy, sz], k)));
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

/** Joins plain geometries into one, dropping everything but positions and normals. */
export function join(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], idx: number[] = [];
  for (const g of parts) {
    const p = g.getAttribute('position'), n = g.getAttribute('normal'), o = pos.length / 3;
    for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nor.push(n.getX(i), n.getY(i), n.getZ(i)); }
    if (g.index) for (let i = 0; i < g.index.count; i++) idx.push(g.index.getX(i) + o); else for (let i = 0; i < p.count; i++) idx.push(i + o);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}
