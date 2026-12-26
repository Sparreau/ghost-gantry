// node tools/convert.mts <in.gcode> <out.beads>
// Writes plain 32-byte records, no header. Prints counts and speed, never the file's contents.
import { closeSync, createReadStream, openSync, writeSync } from 'node:fs';
import { GcodeToBeads, KIND } from '../src/gcode-to-beads.ts';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: node tools/convert.mts <in.gcode> <out.beads>');
  process.exit(2);
}
const fd = openSync(output, 'w');
const kinds = new Array(16).fill(0);
const lengths = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 1e9];
const hist = new Array(lengths.length).fill(0);
const min = [1e9, 1e9, 1e9];
const max = [-1e9, -1e9, -1e9];
let widthLo = 1e9;
let widthHi = 0;
const converter = new GcodeToBeads((bytes) => {
  writeSync(fd, bytes);
  const f = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const u16 = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  for (let i = 0; i < f.length; i += 8) {
    kinds[bytes[i * 4 + 31]]++;
    const len = Math.hypot(f[i + 3] - f[i], f[i + 4] - f[i + 1]);
    hist[lengths.findIndex((l) => len < l)]++;
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], f[i + a]);
      max[a] = Math.max(max[a], f[i + a]);
    }
    widthLo = Math.min(widthLo, u16[i * 2 + 12]);
    widthHi = Math.max(widthHi, u16[i * 2 + 12]);
  }
}, { batch: 1 << 18 });
const t0 = performance.now();
let bytes = 0;
for await (const chunk of createReadStream(input, { highWaterMark: 4 << 20 })) {
  bytes += chunk.length;
  converter.push(chunk);
}
converter.finish();
closeSync(fd);
const s = (performance.now() - t0) / 1000;
const names = Object.keys(KIND);
console.log(JSON.stringify({
  beads: converter.beads,
  megabytes: +(bytes / 1e6).toFixed(1),
  seconds: +s.toFixed(2),
  mbPerSecond: +(bytes / 1e6 / s).toFixed(0),
  ignoredArcs: converter.ignoredArcs,
  kinds: Object.fromEntries(names.map((k, i) => [k, kinds[i]]).filter((e) => e[1])),
  shorterThanMm: Object.fromEntries(lengths.map((l, i) => [l === 1e9 ? 'more' : l, hist[i]])),
  min, max, widthUm: [widthLo, widthHi],
}, null, 1));
