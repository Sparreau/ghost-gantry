// node tools/compare-shots.mts [print...]     pictures of the compare demo, into local/shots/compare/
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gpuLock, LOCAL, open } from './browser.mts';

const names = process.argv.slice(2);
const dir = join(LOCAL, 'shots', 'compare');
mkdirSync(dir, { recursive: true });
const unlock = await gpuLock('compare pictures');
const began = performance.now();
const s = await open({ web: true, width: 1600, height: 900 });
try {
  const views: Record<string, { eye: number[]; at: number[] } | null> = { whole: null };
  for (const name of names.length ? names : ['shifted', 'bracket', 'gear']) {
    await s.page.goto(`${s.url}src/compare/demo/index.html?print=${name}`, { waitUntil: 'load' });
    await s.page.waitForFunction('window.demo', { timeout: 60_000 });
    const state = await s.page.evaluate(async () => {
      const t = performance.now(), st = await (window as any).demo.ready();
      return { status: st.status, line: st.line, notes: st.notes, how: st.placed?.how, beads: (window as any).demo.beads.count, ms: Math.round(performance.now() - t) };
    });
    console.log(name, JSON.stringify(state));
    const close: Record<string, { eye: number[]; at: number[] }> = {
      shifted: { eye: [203, 141, 19], at: [183.5, 167.5, 9.8] },
      good: { eye: [203, 141, 19], at: [183.5, 167.5, 9.8] },
      bracket: { eye: [235, 165, 34], at: [180, 184, 7] },
      gear: { eye: [250, 100, 70], at: [205, 140, 40] },
    };
    for (const view of ['distance', 'shell'] as const) {
      for (const [where, look] of Object.entries({ ...views, close: close[name] })) {
        await s.page.evaluate(async (view, look) => {
          const d = (window as any).demo;
          d.compare.view = view;
          if (look) d.lookFrom(look.eye, look.at);
          await d.still();
        }, view, look);
        writeFileSync(join(dir, `${name}-${view}-${where}.png`), await s.page.screenshot());
      }
      await s.page.evaluate((name) => (window as any).demo.show(name), name);
      await s.page.evaluate(() => (window as any).demo.ready());
    }
    const errors = await s.page.evaluate(() => (window as any).demo.errors);
    if (errors.length) console.error(errors);
  }
} finally {
  await s.close();
  unlock();
  console.log(`held the graphics card for ${((performance.now() - began) / 1000).toFixed(0)} s`);
}
