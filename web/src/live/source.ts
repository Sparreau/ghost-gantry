// What the page shows a print from. The live simulator (LiveClient) is one, a quick look of a file
// (web/src/quicklook) is another, and the page draws both the same way.
import type { LiveState } from './history.ts';
import type { Playback } from './playback.ts';
import type { Hello } from './protocol.ts';

export type LinkStatus = 'connecting' | 'live' | 'offline';

/** Moments that can be shown again. */
export interface Past {
  readonly empty: boolean;
  readonly oldest: number;
  readonly newest: number;
  /** Of a recording: more is on its way. */
  readonly growing?: boolean;
  /** The state at time `t`, held at either end. Reuses one object: copy what you want to keep. */
  sample(t: number): LiveState;
}

export interface PrintSource {
  readonly playback: Playback;
  readonly history: Past | null;
  readonly hello: Hello | null;
  readonly status: LinkStatus;
  connect(): void;
  close(): void;
  /** The state to draw at PC time `now` (seconds, as performance.now() / 1000), or null until there is
   * one. Call once per drawn frame. */
  sample(now?: number): LiveState | null;
  /** How many beads to draw with `state`. */
  beadsToShow(state: LiveState): number;
}
