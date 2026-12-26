// The browser's audio thread asks this for sound, 128 samples at a time.
import { Synth, type Block } from './synth.ts';

declare const sampleRate: number;
declare class AudioWorkletProcessor { readonly port: MessagePort; }
declare function registerProcessor(name: string, kind: new () => AudioWorkletProcessor): void;

export type Message = { block: Block } | { volume: number } | { clear: true };

registerProcessor('printer-sound', class extends AudioWorkletProcessor {
  private readonly synth = new Synth(sampleRate);
  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<Message>) => {
      if ('block' in data) this.synth.push(data.block); else if ('volume' in data) this.synth.volume = data.volume; else this.synth.clear();
    };
  }
  process(_: Float32Array[][], [out]: Float32Array[][]): boolean {
    this.synth.render(out[0]);
    for (let i = 1; i < out.length; i++) out[i].set(out[0]);
    return true;
  }
});
