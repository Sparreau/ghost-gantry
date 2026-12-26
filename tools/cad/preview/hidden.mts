// Marks the parts of a model that can't be seen while it's in one piece, so that the live view can
// leave them out: `extras.hidden` on the part's node in local/models/<model>.
//
//   node tools/cad/preview/hidden.mts toolhead-galileo2.glb
//   node tools/cad/preview/hidden.mts voron24-330.glb catalog/voron24-330/structure.json
//
//   "always"  can't be seen from outside, even with the panels and skirts off
//   "closed"  can be seen once the panels or skirts are off
//
// A frame and a toolhead are each looked at on their own, so a mark holds whatever they're joined to.
// With a structure the gantry is also put in several places, and there are eyes inside the chamber.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { arg, browse, local, serve } from './serve.mts';

const [given, structure] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
if (!given) { console.error('usage: node hidden.mts <a .glb in local/models> [structure.json]'); process.exit(2); }
const model = basename(given);
const port = Number(arg('port', '28112')), stop = await serve(port, structure ? { '/structure.json': resolve(structure) } : {});
let result: { hidden: Record<string, string>; parts: number; views: number; seconds: number; mm: number; bodies: string[]; covers: number } | undefined;
const failed = await browse(`http://127.0.0.1:${port}/hidden.html?model=${model}${structure ? '&structure' : ''}`, async (page) => {
  await page.waitForFunction('window.result', { timeout: 175_000 });
  result = await page.evaluate('window.result');
});
await stop();
if (failed || !result) process.exit(1);

const file = join(local, 'models', model), b = readFileSync(file), size = b.readUInt32LE(12), json = JSON.parse(b.subarray(20, 20 + size).toString('utf8'));
const less = [0, 0, 0, 0], whole = [0, 0, 0, 0], count: Record<string, number> = {};
for (const n of json.nodes) {
  if (!n.extras?.cad_path) continue;
  const how = result.hidden[n.extras.cad_path];
  if (how) { n.extras.hidden = how; count[how] = (count[how] ?? 0) + 1; } else delete n.extras.hidden;
  let last = 0;
  for (let l = 0; l < 4; l++) {
    last = n.children?.map((c: number) => json.nodes[c].extras).find((e: any) => e?.lod === l)?.triangles ?? last;
    whole[l] += last; if (!how) less[l] += last;
  }
}
const text = Buffer.from(JSON.stringify(json), 'utf8'), pad = Buffer.alloc((4 - (text.length % 4)) % 4, 0x20), rest = b.subarray(20 + size), head = Buffer.alloc(20);
head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + text.length + pad.length + rest.length, 8); head.writeUInt32LE(text.length + pad.length, 12); head.write('JSON', 16);
writeFileSync(file, Buffer.concat([head, text, pad, rest]));
console.log(`${model}: ${result.parts} parts, ${count.always ?? 0} always hidden, ${count.closed ?? 0} hidden by the ${result.covers} covers; ${result.views} views of ${result.mm.toFixed(2)} mm a pixel in ${result.seconds.toFixed(0)} s, bodies ${result.bodies.join(', ')}`);
console.log(`  triangles by level ${whole.join(', ')}; without hidden parts ${less.join(', ')}`);
if (process.argv.includes('--list')) for (const [p, how] of Object.entries(result.hidden)) console.log(`  ${how} ${p}`);
