// Which moment to show. Live, it stays a few hundredths of a second behind the simulator so there
// is always a frame on either side to blend; otherwise it plays the kept history at any speed.
//
// A recording, such as a quick look, has no "now". There, `live()` goes to the end, and follows it if
// more is still coming; playing stops at the end, and playing again from there starts over.
import type { Past } from './source.ts';

export interface PlaybackState {
  mode: 'live' | 'replay';
  playing: boolean;
  speed: number;
  /** Simulated time being shown. */
  t: number;
  oldest: number;
  newest: number;
  /** How far behind the simulator, in seconds. */
  behind: number;
}

export class Playback {
  mode: 'live' | 'replay' = 'live';
  playing = true;
  speed = 1;
  t = 0;
  /** Simulated seconds that passed on screen in the last `advance`: 0 when paused, negative after
   * going back. Blur follows this. */
  step = 0;
  /** How far behind live playback aims to stay. Follows how unevenly frames arrive. */
  delay = 0.05;

  readonly recording: boolean;
  private readonly history: () => Past | null;
  /** This PC's clock less the simulator's, for the frames that arrived quickest. */
  private offset = NaN;
  private rate = 1;

  /** Real seconds to machine seconds. Replay has its own independent rate. */
  setRate(rate: number): void {
    if (rate === this.rate || !(rate > 0 && Number.isFinite(rate))) return;
    this.rate = rate;
    this.offset = NaN; this.late = 0; this.lastFrame = -Infinity;
  }
  private interval = 1 / 60;
  private late = 0;
  private lastFrame = -Infinity;
  private lastArrival = -Infinity;
  private clock = NaN;
  private started = false;

  constructor(history: () => Past | null, recording = false) { this.history = history; this.recording = recording; }

  /** Another simulator run: forget its clock. */
  reset(): void {
    this.rate = 1;
    this.offset = NaN; this.late = 0; this.lastFrame = this.lastArrival = -Infinity; this.started = false;
    this.mode = 'live'; this.playing = true; this.speed = 1;
  }

  /** A frame for simulated time `t` arrived now. `now` is this PC's clock in seconds. */
  arrived(t: number, now: number): void {
    if (!(t > this.lastFrame)) return;
    const o = now * this.rate - t;
    if (this.lastFrame > -Infinity) {
      const gap = t - this.lastFrame;
      if (gap < 1) this.interval += (gap - this.interval) * 0.1;
    }
    if (Number.isNaN(this.offset) || o < this.offset - 1) { this.offset = o; this.late = 0; }
    else {
      const wait = Math.min(1, Math.max(0, now - this.lastArrival));
      if (o < this.offset) this.offset += (o - this.offset) * 0.5;
      else this.offset += Math.min(o - this.offset, 0.01 * wait); // clocks drift; follow slowly
      const l = o - this.offset;
      this.late = l > this.late ? l : this.late + (l - this.late) * Math.min(1, wait * 0.3);
    }
    this.lastFrame = t; this.lastArrival = now;
    const want = Math.min(0.5, Math.max(0.02, this.interval * 1.25 + this.late * 1.1));
    this.delay += (want - this.delay) * (want > this.delay ? 0.2 : 0.02);
  }

  /** Move on to the PC time `now`, and get the simulated time to show. */
  advance(now: number): number {
    const h = this.history();
    const dt = Number.isNaN(this.clock) ? 0 : Math.max(0, now - this.clock);
    this.clock = now;
    const before = this.t;
    if (!h || h.empty) { this.step = 0; return this.t; }
    if (this.recording) { this.replay(h, Math.min(dt, 0.25)); return this.t; } // a hidden page draws nothing, so nothing was missed
    if (this.mode === 'live') {
      // Caught up with what was missed, but no frame has come as it happened yet, so there's no clock to go by.
      if (Number.isNaN(this.offset)) { this.t = h.newest; this.step = 0; return this.t; }
      const realStep = dt * this.rate;
      let goal = now * this.rate - this.offset - this.delay;
      if (goal > h.newest + 0.25) {
        // Frames stopped: the simulator paused. When they start again its clock is behind by the
        // length of the pause, so line up afresh.
        this.offset = now * this.rate - h.newest; this.late = 0;
        goal = h.newest;
      }
      const error = goal - (this.t + realStep);
      if (!this.started || Math.abs(error) > 0.5) { this.t = goal; this.started = true; }
      else this.t += realStep * Math.min(1.1, Math.max(0.9, 1 + error * 3)); // too small a change to see
      this.t = Math.min(this.t, h.newest);
      if (this.t < before && before <= h.newest) this.t = before; // live never runs backward
    } else {
      if (this.playing) this.t += dt * this.speed;
      if (this.t >= h.newest) {
        this.t = h.newest;
        if (this.playing && this.speed >= 1) this.live();
      }
      if (this.t < h.oldest) { this.t = h.oldest; }
    }
    this.step = this.started ? this.t - before : 0;
    this.started = true;
    return this.t;
  }

  private replay(h: Past, dt: number): void {
    if (this.mode === 'live') {
      // It grows by minutes at a time. That's a jump, not a motion to blur.
      this.t = h.newest; this.step = 0;
      if (!h.growing) { this.mode = 'replay'; this.playing = false; }
      return;
    }
    const before = this.t;
    if (this.playing) this.t += dt * this.speed;
    if (this.t >= h.newest) { this.t = h.newest; if (this.speed > 0 && !h.growing) this.playing = false; }
    if (this.t <= h.oldest) { this.t = h.oldest; if (this.speed < 0) this.playing = false; }
    this.step = this.t - before;
  }

  /** Follow the simulator. */
  live(): void { this.mode = 'live'; this.playing = true; this.speed = this.recording ? Math.abs(this.speed) || 1 : 1; }
  pause(): void { this.mode = 'replay'; this.playing = false; }
  /** Carry on from here at the current speed, still behind the simulator. */
  play(): void {
    const h = this.recording ? this.history() : null;
    if (h && !h.empty && !h.growing) {
      if (this.speed > 0 && this.t >= h.newest) this.seek(h.oldest);
      else if (this.speed < 0 && this.t <= h.oldest) this.seek(h.newest);
    }
    this.playing = true;
  }
  /** 1 is normal, 0.1 is ten times slower, -1 is backward. */
  setSpeed(speed: number): void {
    this.speed = speed;
    if (speed !== 1) this.mode = 'replay';
  }
  /** Show this moment. Keeps playing if it was playing. */
  seek(t: number): void {
    const h = this.history();
    if (!h || h.empty) return;
    if (this.mode === 'live') this.mode = 'replay';
    this.t = Math.min(h.newest, Math.max(h.oldest, t));
  }
  nudge(seconds: number): void { this.pause(); this.seek(this.t + seconds); }

  get state(): PlaybackState {
    const h = this.history();
    const newest = h?.newest ?? 0;
    return { mode: this.mode, playing: this.playing, speed: this.speed, t: this.t, oldest: h?.oldest ?? 0, newest, behind: Math.max(0, newest - this.t) };
  }
}
