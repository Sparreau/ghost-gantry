// node tools/shot.mts <file> [options]     pictures of a print, into local/shots/beads/
//   --views full,close,grazing,cutaway,custom:mm/side/lift/slide,from:x/y/z/x/y/z (eye, target; mm)   --tag name   --query "a=b&c=d"
//   --crop x,y,w,h   --eval "bench.beads.core.look.shadows = false"
//   --layers 0-120   --count 500000   --color kind
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gpuLock, LOCAL, open, ready } from './browser.mts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    views: { type: 'string', default: 'full,close,grazing,cutaway' },
    tag: { type: 'string', default: 'try' },
    query: { type: 'string', default: '' },
    layers: { type: 'string' },
    count: { type: 'string' },
    color: { type: 'string' },
    crop: { type: 'string' },
    eval: { type: 'string' },
  },
});
const file = positionals[0];
const dir = join(LOCAL, 'shots', 'beads');
mkdirSync(dir, { recursive: true });
const unlock = await gpuLock('beads shot');
const s = await open();
try {
  await ready(s.page, `${s.url}?bare=1&w=2560&h=1440&${o.query}`);
  console.log(JSON.stringify(await s.page.evaluate((f) => window.bench.load(f), file)));
  await s.page.evaluate(() => window.bench.prepare());
  await s.page.evaluate((layers, count, color) => {
    const b = window.bench.beads;
    if (layers) b.setVisibleLayers(...(layers.split('-').map(Number) as [number, number]));
    if (count) b.setVisibleCount(+count);
    if (color) b.colorBy(color as any);
  }, o.layers, o.count, o.color);
  if (o.eval) await s.page.evaluate(o.eval);
  const crop = o.crop?.split(',').map(Number);
  const clip = crop && { x: crop[0], y: crop[1], width: crop[2], height: crop[3] };
  for (const view of o.views!.split(',')) {
    const [leg, nums] = view.split(':');
    const cut = leg === 'cutaway' && !o.layers;
    await s.page.evaluate(async (l, n, half) => {
      const b = window.bench;
      if (half) b.beads.setVisibleLayers(0, Math.floor(b.beads.layers.length * 0.5));
      if (l === 'from') {
        b.lookFrom(n!.slice(0, 3), n!.slice(3));
        for (let i = 0; i < 40; i++) { b.draw(); await b.settled(); }
      } else if (l === 'moving') await b.moving('full', 0.44, 0.5, 40);
      else await b.still(l as any, l === 'full' ? 0.5 : l === 'close' ? 0.4 : 0.5, n as any);
      if (half) b.beads.setVisibleLayers();
    }, leg, nums?.split('/').map(Number), cut);
    const name = join(dir, `${o.tag}-${file}-${view.replace(/[:/]/g, '_')}.png`);
    await s.page.screenshot({ path: name as `${string}.png`, clip });
    console.log(name, JSON.stringify(await s.page.evaluate(() => window.bench.beads.stats().drawn)));
  }
  const errors = await s.page.evaluate(() => window.bench.errors);
  if (errors.length) console.log('ERRORS', errors.join('\n').slice(0, 3000));
} finally {
  await s.close();
  unlock();
}
