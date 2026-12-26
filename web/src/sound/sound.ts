// The page's speaker. Off until it's asked for, as browsers want: they let a page make sound only
// after a click or a key.
import type { PrintSource } from '../live/source.ts';
import { History } from '../live/history.ts';
import { Listener } from './listen.ts';
import type { Block } from './synth.ts';
import type { Message } from './worklet.ts';
import worklet from './worklet.ts?worker&url';

export class Sound {
  volume: number;
  wanted = false;
  private audio: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private listener = new Listener();
  private before = NaN;
  private last: { block: Block; at: number } | null = null;

  constructor(volume: number) { this.volume = volume; }

  /** Is it on, and does the browser let it play? */
  get on(): boolean { return this.wanted && this.audio?.state === 'running' && !!this.node; }

  /** Call this from a click or a key. */
  async turn(on: boolean): Promise<void> {
    this.wanted = on;
    if (!on) { this.say({ clear: true }); await this.audio?.suspend(); return; }
    if (!this.audio) {
      const audio = this.audio = new AudioContext({ latencyHint: 'interactive' });
      await audio.audioWorklet.addModule(worklet);
      this.node = new AudioWorkletNode(audio, 'printer-sound', { numberOfInputs: 0, outputChannelCount: [2] });
      this.node.connect(audio.destination);
    }
    this.setVolume(this.volume);
    if (this.wanted) await this.audio.resume();
  }

  setVolume(v: number): void { this.volume = v; this.say({ volume: v * v }); }   // ears hear steps in loudness, not amounts

  /** Call once for each picture, after `source.sample(now)`. */
  follow(source: PrintSource, now: number): void {
    const seconds = Math.min(0.1, now - this.before); this.before = now;
    const h = source.history, s = h instanceof History && !h.empty ? h.shown : null, p = source.playback;
    if (!this.on || !s || !(seconds > 0)) return;
    const step = p.step, rate = p.mode === 'live' ? 1 : p.speed;
    if (Math.abs(step) > 0.3 + 2 * Math.abs(rate) * seconds) return;   // a jump to another moment
    // A picture now and then finds no newer moment. That's not a printer standing still.
    const late = step === 0 && p.playing && this.last && now - this.last.at < 0.05;
    const block = late ? { ...this.last!.block, seconds, clicks: [] } : this.listener.block(h as History, s, source.hello?.fan_rps ?? {}, step, seconds, rate);
    if (!late) this.last = step === 0 ? null : { block, at: now };
    this.say({ block });
  }

  /** The last `size` samples that came out, for tests. */
  tap(size = 32768): { rate: number; read(): Float32Array } | null {
    if (!this.audio || !this.node) return null;
    const a = this.audio.createAnalyser(); a.fftSize = size; this.node.connect(a);
    return { rate: this.audio.sampleRate, read: () => { const d = new Float32Array(size); a.getFloatTimeDomainData(d); return d; } };
  }

  private say(m: Message): void { this.node?.port.postMessage(m); }
}
