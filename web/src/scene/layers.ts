/** Where a new height begins in the print: its height in mm, and its first bead. */
export interface Height { z: number; first: number }

/** Heights closer than this are one layer: loose lines sag, each by its own amount. */
const SAME = 0.04;

/** Counts a print's layers. The beads begin a new height wherever one lies higher or lower than the last,
 * which a sagging line does in the middle of a layer; a layer is one that rises above all before it. */
export class LayerCount {
  private from: readonly Height[] | null = null;
  private done = 0;
  private top = -Infinity;
  /** Where each layer starts. */
  private starts: Height[] = [];

  /** The layer bead number `shown` - 1 is in, from 1, and its height. Null when there's nothing. */
  at(heights: readonly Height[], shown: number): { n: number; z: number } | null {
    if (heights !== this.from || heights.length < this.done) { this.from = heights; this.done = 0; this.top = -Infinity; this.starts = []; }
    for (; this.done < heights.length; this.done++) {
      const h = heights[this.done]; if (h.z < this.top + SAME) continue;
      this.top = h.z; this.starts.push(h);
    }
    const L = this.starts; if (!shown || !L.length) return null;
    let lo = 0, hi = L.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (L[m].first < shown) lo = m; else hi = m - 1; }
    return { n: lo + 1, z: L[lo].z };
  }
}
