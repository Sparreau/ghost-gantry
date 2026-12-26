// Bead records on the graphics card, plus the small index the CPU keeps: a box around every 16
// beads (to skip hidden groups quickly) and where each layer starts.

import { UNMARKED } from './miss.ts';

export const BEAD_BYTES = 32;
export const CLUSTER = 16;

export interface Layer {
  /** Height of the top of the layer, mm. */
  z: number;
  /** Index of its first bead. */
  first: number;
}

export class BeadStore {
  count = 0;
  capacity = 0;
  layers: Layer[] = [];
  beads!: GPUBuffer;
  clusters!: GPUBuffer;
  stamps!: GPUBuffer;
  /** How far each bead is from where it should be, if someone compared them. See setMarks. */
  marks!: GPUBuffer;
  /** Goes up when the bed is cleared. */
  plate = 0;
  /** Box around all beads, mm. */
  readonly lo = [Infinity, Infinity, Infinity];
  readonly hi = [-Infinity, -Infinity, -Infinity];
  /** Goes up when the buffers are replaced by larger ones. */
  generation = 0;

  private readonly device: GPUDevice;
  /** What `clusters` holds. */
  private boxes = new Float32Array(0);
  private part = { first: 0, count: 0, plate: -1, lo: [0, 0, 0], hi: [0, 0, 0] };
  private readonly box = new Float32Array(8);
  /** Temperatures of the lines so far, blobs and strings aside, degrees C. */
  coldest = Infinity;
  hottest = -Infinity;
  private solid = false;
  private layerHeight = 0;

  constructor(device: GPUDevice, capacity: number) {
    this.device = device;
    this.setMarks(null);
    this.reserve(Math.max(capacity, 4096));
  }

  get bytes(): number {
    return this.beads.size + this.clusters.size + this.stamps.size + this.marks.size;
  }

  /** Two numbers a bead from `first` on, thousandths of a millimeter; UNMARKED where there's nothing
   * to say. Beads past the end have nothing to say either. Null forgets them all. */
  setMarks(marks: Int16Array | null, first = 0): void {
    const old = this.marks as GPUBuffer | undefined;
    const need = marks ? (first + marks.length / 2) * 4 : 4;
    if (!old || !marks || need > old.size) {
      const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const size = marks ? Math.max(need, Math.min(this.capacity * 4, 1 << 28), 4) : 4;
      this.marks = this.device.createBuffer({ label: 'beads marks', size, usage, mappedAtCreation: true });
      new Int16Array(this.marks.getMappedRange()).fill(UNMARKED);
      this.marks.unmap();
      if (old && marks && first > 0) {
        const e = this.device.createCommandEncoder();
        e.copyBufferToBuffer(old, 0, this.marks, 0, Math.min(old.size, first * 4));
        this.device.queue.submit([e.finish()]);
      }
      old?.destroy();
      this.generation++;
    }
    if (marks?.length) this.device.queue.writeBuffer(this.marks, first * 4, marks.buffer, marks.byteOffset, marks.byteLength);
  }

  /** Makes room for this many beads. Copying happens on the graphics card. */
  reserve(capacity: number): void {
    capacity = Math.ceil(capacity / CLUSTER) * CLUSTER;
    if (capacity <= this.capacity) return;
    const limit = Math.min(
      this.device.limits.maxBufferSize,
      this.device.limits.maxStorageBufferBindingSize,
    );
    if (capacity * BEAD_BYTES > limit) {
      const most = Math.floor(limit / BEAD_BYTES / CLUSTER) * CLUSTER;
      if (this.capacity >= most) {
        throw new Error(
          `${capacity} beads need a ${capacity * BEAD_BYTES}-byte buffer and this device allows ` +
            `${limit}. Create it with deviceLimits(adapter).`,
        );
      }
      capacity = most;
    }
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const make = (label: string, size: number) =>
      this.device.createBuffer({ label: `beads ${label}`, size, usage });
    const beads = make('records', capacity * BEAD_BYTES);
    const clusters = make('clusters', (capacity / CLUSTER) * 32);
    const stamps = make('stamps', capacity * 4);
    if (this.count > 0) {
      const e = this.device.createCommandEncoder();
      e.copyBufferToBuffer(this.beads, 0, beads, 0, this.count * BEAD_BYTES);
      const used = Math.ceil(this.count / CLUSTER);
      e.copyBufferToBuffer(this.clusters, 0, clusters, 0, used * 32);
      e.copyBufferToBuffer(this.stamps, 0, stamps, 0, this.count * 4);
      this.device.queue.submit([e.finish()]);
    }
    this.beads?.destroy();
    this.clusters?.destroy();
    this.stamps?.destroy();
    this.beads = beads;
    this.clusters = clusters;
    this.stamps = stamps;
    this.capacity = capacity;
    this.generation++;
  }

  /** Adds whole 32-byte records. Returns the index of the first new bead. */
  append(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): number {
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (view.byteLength % BEAD_BYTES !== 0) throw new Error('append needs whole 32-byte records');
    const n = view.byteLength / BEAD_BYTES;
    const first = this.count;
    if (n === 0) return first;
    const need = first + n;
    if (need > this.capacity) this.reserve(Math.max(need, Math.ceil(this.capacity * 1.6)));
    if (need > this.capacity) throw new Error('out of room for beads');
    this.device.queue.writeBuffer(this.beads, first * BEAD_BYTES, view);
    // Reading floats needs 4-byte alignment.
    const f =
      view.byteOffset % 4 === 0
        ? new Float32Array(view.buffer, view.byteOffset, n * 8)
        : new Float32Array(view.slice().buffer);
    this.index(f, first, n);
    this.count = need;
    return first;
  }

  clear(): void {
    this.plate++;
    if (this.marks.size > 4) this.setMarks(null);
    this.solid = false;
    this.coldest = Infinity;
    this.hottest = -Infinity;
    this.count = 0;
    this.layers = [];
    this.lo.fill(Infinity);
    this.hi.fill(-Infinity);
  }

  /** Box around the beads from `first` on, or up to 15 before it. Null if there are none. */
  boxFrom(first: number): { lo: number[]; hi: number[] } | null {
    if (first >= this.count) return null;
    let p = this.part;
    if (p.first !== first || p.plate !== this.plate) {
      p = this.part = {
        first, count: first, plate: this.plate,
        lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity],
      };
    }
    if (p.count < this.count) {
      for (let c = Math.floor(p.count / CLUSTER); c * CLUSTER < this.count; c++) {
        for (let a = 0; a < 3; a++) {
          p.lo[a] = Math.min(p.lo[a], this.boxes[c * 8 + a]);
          p.hi[a] = Math.max(p.hi[a], this.boxes[c * 8 + 4 + a]);
        }
      }
      p.count = this.count;
    }
    return p;
  }

  dispose(): void {
    this.beads.destroy();
    this.clusters.destroy();
    this.stamps.destroy();
    this.marks.destroy();
  }

  private index(f: Float32Array, first: number, n: number): void {
    const c0 = Math.floor(first / CLUSTER);
    const c1 = Math.ceil((first + n) / CLUSTER);
    const out = new Float32Array((c1 - c0) * 8);
    const box = this.box;
    if (first % CLUSTER === 0) this.resetBox();
    const lo = this.lo;
    const hi = this.hi;
    let z = this.layers.length ? this.layers[this.layers.length - 1].z : -Infinity;
    const u32 = new Uint32Array(f.buffer, f.byteOffset, f.length);
    for (let i = 0; i < n; i++) {
      const o = i * 8;
      const x0 = f[o];
      const y0 = f[o + 1];
      const z0 = f[o + 2];
      const x1 = f[o + 3];
      const y1 = f[o + 4];
      const z1 = f[o + 5];
      const wh = u32[o + 6];
      const r = (wh & 0xffff) * 0.0005;
      const h = (wh >>> 16) * 0.001;
      const ax = (x0 < x1 ? x0 : x1) - r;
      const bx = (x0 > x1 ? x0 : x1) + r;
      const ay = (y0 < y1 ? y0 : y1) - r;
      const by = (y0 > y1 ? y0 : y1) + r;
      const az = (z0 < z1 ? z0 : z1) - h;
      const bz = z0 > z1 ? z0 : z1;
      if (ax < box[0]) box[0] = ax;
      if (ay < box[1]) box[1] = ay;
      if (az < box[2]) box[2] = az;
      if (bx > box[4]) box[4] = bx;
      if (by > box[5]) box[5] = by;
      if (bz > box[6]) box[6] = bz;
      // A new layer when the height changes by a good part of a layer, so a spiral vase doesn't
      // make every bead its own layer.
      // Strings (9) sag, purged plastic (8) piles up, and plastic pushed out standing still or moving
      // up or down is a blob or a column: none of them starts a layer.
      const kind = u32[o + 7] >>> 24;
      const run = Math.hypot(x1 - x0, y1 - y0);
      const loose = kind === 8 || kind === 9 || run < 0.05 || Math.abs(z1 - z0) > run * 0.5;
      const temp = (u32[o + 7] & 0xffff) * 0.1;
      if (!loose && temp > 0) {
        if (temp < this.coldest) this.coldest = temp;
        if (temp > this.hottest) this.hottest = temp;
      }
      if (loose) {
        if (this.layers.length === 0) this.layers.push({ z: z0, first: first + i });
      } else if (!this.solid) {
        // Whatever came out before the first real line belongs to its layer.
        this.solid = true;
        this.layers = [{ z: z0, first: 0 }];
        z = z0;
        this.layerHeight = h;
      } else if (Math.abs(z0 - z) > Math.max(this.layerHeight * 0.4, 0.004)) {
        this.layers.push({ z: z0, first: first + i });
        z = z0;
        this.layerHeight = h;
      }
      const at = first + i + 1;
      if (at % CLUSTER === 0 || i === n - 1) {
        out.set(box, (Math.floor((at - 1) / CLUSTER) - c0) * 8);
        for (let a = 0; a < 3; a++) {
          if (box[a] < lo[a]) lo[a] = box[a];
          if (box[a + 4] > hi[a]) hi[a] = box[a + 4];
        }
        if (at % CLUSTER === 0) this.resetBox();
      }
    }
    this.device.queue.writeBuffer(this.clusters, c0 * 32, out);
    if (this.boxes.length < c1 * 8) {
      const more = new Float32Array(Math.max(c1 * 8, (this.capacity / CLUSTER) * 8));
      more.set(this.boxes);
      this.boxes = more;
    }
    this.boxes.set(out, c0 * 8);
  }

  private resetBox(): void {
    this.box.set([Infinity, Infinity, Infinity, 0, -Infinity, -Infinity, -Infinity, 0]);
  }
}
