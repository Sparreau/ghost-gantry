// Turns bead messages into one unbroken list: each bead exactly once, in order, whatever the
// connection does.
import { BEAD_BYTES, BEAD_HEADER_BYTES, BEAD_MAGIC } from './protocol.ts';

export interface BeadBatch {
  plate: number;
  /** Index of the first bead here. Always the number of beads handed over before it. */
  first: number;
  count: number;
  /** The records, 32 bytes each, as they came. Starts on a 16 byte boundary. */
  bytes: Uint8Array<ArrayBuffer>;
}

export interface BeadListener {
  /** Beads to add at the end. The bytes belong to the listener. */
  onBeads(batch: BeadBatch): void;
  /** The bed was cleared or the simulator restarted. Drop everything; numbers start from 0. */
  onClear(plate: number): void;
}

export class BeadFeed {
  plate = -1;
  /** Beads handed over so far on this plate. */
  count = 0;
  /** For showing how healthy the link is. */
  readonly stats = { overlaps: 0, gaps: 0, stale: 0 };
  private asked = false;
  private readonly listener: BeadListener;
  private readonly ask: (from: number, plate: number | undefined) => void;

  constructor(listener: BeadListener, ask: (from: number, plate: number | undefined) => void) {
    this.listener = listener;
    this.ask = ask;
  }

  /** Forget everything: another simulator run. */
  reset(): void {
    if (this.plate >= 0) this.listener.onClear(0);
    this.plate = -1; this.count = 0; this.asked = false;
  }

  /** Ask for what's missing. Call on every new connection. */
  resume(): void {
    this.asked = true;
    this.ask(this.count, this.plate < 0 ? undefined : this.plate);
  }

  accept(message: ArrayBuffer): void {
    if (message.byteLength < BEAD_HEADER_BYTES) throw new Error('bead message shorter than its header');
    const v = new DataView(message);
    if (v.getUint32(0, true) !== BEAD_MAGIC) throw new Error('not a bead message');
    const plate = v.getUint32(4, true), first = v.getUint32(8, true), count = v.getUint32(12, true);
    if (message.byteLength !== BEAD_HEADER_BYTES + count * BEAD_BYTES) throw new Error(`bead message says ${count} beads but has ${message.byteLength} bytes`);

    if (plate < this.plate) { this.stats.stale++; return; }
    if (plate > this.plate) {
      const had = this.plate >= 0;
      this.plate = plate; this.count = 0; this.asked = false;
      if (had) this.listener.onClear(plate);
    }
    if (first > this.count) {
      // Something went missing. Ask once, and ignore the rest until it arrives.
      this.stats.gaps++;
      if (!this.asked) this.resume();
      return;
    }
    this.asked = false;
    const skip = this.count - first;
    if (skip >= count) { if (count) this.stats.overlaps++; return; }
    if (skip) this.stats.overlaps++;
    const bytes = new Uint8Array(message, BEAD_HEADER_BYTES + skip * BEAD_BYTES);
    const batch = { plate, first: this.count, count: count - skip, bytes };
    this.count += batch.count;
    this.listener.onBeads(batch);
  }
}
