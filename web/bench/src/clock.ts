// Graphics-card time per frame and per pass, from timestamp queries.

const SLOTS = 64;

export class GpuClock {
  /** Milliseconds per pass, newest frame last. */
  readonly frames: Record<string, number>[] = [];
  enabled = true;
  private readonly device: GPUDevice;
  private readonly set: GPUQuerySet | null;
  private readonly resolved: GPUBuffer | null;
  private free: GPUBuffer[] = [];
  private labels: string[] = [];
  private pending: Promise<void>[] = [];

  constructor(device: GPUDevice) {
    this.device = device;
    if (device.features.has('timestamp-query')) {
      this.set = device.createQuerySet({ type: 'timestamp', count: SLOTS * 2 });
      this.resolved = device.createBuffer({
        size: SLOTS * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
    } else {
      this.set = null;
      this.resolved = null;
    }
  }

  readonly pass = (label: string): GPUComputePassTimestampWrites | undefined => {
    if (!this.set || !this.enabled || this.labels.length >= SLOTS) return undefined;
    const i = this.labels.push(label) - 1;
    return { querySet: this.set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 };
  };

  private mark(label: string): void {
    const w = this.pass(label);
    if (!w) return;
    const e = this.device.createCommandEncoder();
    e.beginComputePass({ timestampWrites: w }).end();
    this.device.queue.submit([e.finish()]);
  }

  begin(): void {
    this.labels = [];
    this.mark('start');
  }

  end(): void {
    if (!this.set || !this.resolved || !this.enabled) return;
    this.mark('stop');
    const labels = this.labels;
    const size = labels.length * 16;
    const out = this.free.pop() ?? this.device.createBuffer({
      size: SLOTS * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const e = this.device.createCommandEncoder();
    e.resolveQuerySet(this.set, 0, labels.length * 2, this.resolved, 0);
    e.copyBufferToBuffer(this.resolved, 0, out, 0, size);
    this.device.queue.submit([e.finish()]);
    this.pending.push(out.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigInt64Array(out.getMappedRange());
      const f: Record<string, number> = {};
      for (let i = 0; i < labels.length; i++) {
        f[labels[i]] = (f[labels[i]] ?? 0) + Number(t[i * 2 + 1] - t[i * 2]) / 1e6;
      }
      f.frame = Number(t[labels.length * 2 - 1] - t[0]) / 1e6;
      delete f.start;
      delete f.stop;
      this.frames.push(f);
      out.unmap();
      this.free.push(out);
    }));
  }

  async drain(): Promise<Record<string, number>[]> {
    await Promise.all(this.pending);
    this.pending = [];
    return this.frames.splice(0);
  }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p + 0.5))];
}
