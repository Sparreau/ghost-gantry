// node tools/record.mts <name> [ws://127.0.0.1:28220/state] [--seconds 5]
// Saves a simulator's current plate as local/beads/<name>.beads, with its colors in <name>.json.
// Only asks for beads; changes nothing in the simulator.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LOCAL } from './browser.mts';

const { values: o, positionals: [name, url = 'ws://127.0.0.1:28220/state'] } = parseArgs({
  allowPositionals: true, options: { seconds: { type: 'string', default: '5' } },
});
if (!name || !/^ws:\/\/127\.0\.0\.1:/.test(url)) throw new Error('usage: record.mts <name> ws://127.0.0.1:<port>/state');
const colors: Record<string, string> = {};
let parts: Uint8Array[] = [];
let have = 0;
let plate = -1;
let hello: any = null;
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
ws.onmessage = ({ data }) => {
  if (typeof data === 'string') {
    const m = JSON.parse(data);
    if (m.type === 'hello') {
      hello = m;
      ws.send(JSON.stringify({ beads_from: 0 }));
    }
    for (const [n, t] of Object.entries<any>(m.tools ?? {})) if (t?.color) colors[n] = t.color;
    Object.assign(colors, m.mixes ?? {});
    return;
  }
  const h = new DataView(data);
  if (h.getUint32(0, true) !== 0x44414542) throw new Error('not a bead message');
  if (h.getUint32(4, true) !== plate) {
    plate = h.getUint32(4, true);
    parts = [];
    have = 0;
  }
  if (h.getUint32(8, true) !== have) throw new Error(`gap: got ${h.getUint32(8, true)}, wanted ${have}`);
  parts.push(new Uint8Array(data, 16));
  have += h.getUint32(12, true);
};
await new Promise((ok, no) => {
  ws.onerror = () => no(new Error(`can't reach ${url}`));
  setTimeout(ok, Number(o.seconds) * 1000);
});
ws.close();
const all = Buffer.concat(parts);
writeFileSync(join(LOCAL, 'beads', `${name}.beads`), all);
writeFileSync(join(LOCAL, 'beads', `${name}.json`), JSON.stringify({ printer: hello?.printer, colors }, null, 1));
const kinds: Record<number, number> = {};
const tools = new Set<number>();
let dots = 0;
let flat = 0;
const heights = new Set<number>();
for (let i = 0; i < all.length; i += 32) {
  const f = (k: number) => all.readFloatLE(i + k * 4);
  if (Math.hypot(f(3) - f(0), f(4) - f(1)) < 0.002) dots++;
  if (all.readUInt16LE(i + 24) === 0 || all.readUInt16LE(i + 26) === 0) flat++;
  heights.add(Math.round(f(2) * 1000));
  kinds[all[i + 31]] = (kinds[all[i + 31]] ?? 0) + 1;
  tools.add(all[i + 30]);
}
console.log(JSON.stringify({ printer: hello?.printer, plate, beads: have, dots, flat, heights: heights.size, kinds, tools: tools.size, colors: Object.keys(colors).length }));
process.exit(0);
