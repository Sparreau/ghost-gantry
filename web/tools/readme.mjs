// Takes the README's pictures of the page: node tools/readme.mjs [names]. The page must be served (npx vite), with
// SIM voron-24 idle for `swap` and running for `faults`, and a quick look called gyroid-vase (any other: LOOK=name) for the prints.
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { open } from './shots.mjs';

const OUT = join(import.meta.dirname, '../../docs/images'), LOOK = process.env.LOOK ?? 'gyroid-vase', only = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });
/** Moves a quick look to a share of its print. */
const at = (page, share) => page.evaluate((k) => { const p = sim.quick.playback, s = p.state; p.seek(s.oldest + k * (s.newest - s.oldest)); p.pause(); }, share);
const click = (page, name) => page.getByRole('button', { name, exact: true }).first().click();
const look = (page, view) => page.evaluate((v) => sim.setView(v), view);

const SHOTS = {
  page: { query: `&quick=${LOOK}`, async set(p) { await at(p, 0.93); await look(p, 'printer'); await click(p, 'Doors'); } },
  nozzle: { query: `&quick=${LOOK}`, bare: true, async set(p) { await at(p, 0.55); await look(p, 'nozzle'); } },
  apart: { query: '', bare: true, async set(p) { await look(p, 'toolhead'); await p.evaluate(() => { sim.takeApart(1); sim.camera.position.lerp(sim.controls.target, 0.3); sim.controls.update(); sim.live.disturb(); }); } },
  gears: { query: `&quick=${LOOK}`, bare: true, async set(p) { await at(p, 0.55); await look(p, 'gears'); } },
  'ten-color': { printer: 'ten-color', query: '', bare: true, async set(p) { await look(p, 'printer'); } },
  faults: { query: '', async set(p) { await look(p, 'toolhead'); await click(p, 'Controls'); await p.locator('.faults').scrollIntoViewIfNeeded(); } },
  swap: { query: '', async set(p) { await p.waitForFunction(() => sim.link.status === 'live' && sim.state); await look(p, 'toolhead'); await click(p, 'Parts'); await p.locator('[data-swap$="a4t-g2"]').first().click(); await p.getByText("The simulator runs with these parts.").waitFor({ timeout: 300000 }); await p.waitForTimeout(9000); } },
};
for (const [name, s] of Object.entries(SHOTS)) {
  if (only.length && !only.includes(name)) continue;
  const { page, log, close } = await open({ url: process.env.PAGE, width: 1440, height: 810, bare: !!s.bare, query: `?printer=${s.printer ?? 'voron-24'}&q=ultra${s.query}` });
  try {
    if (s.query) await page.waitForFunction(() => sim.quick?.info.loaded === 1, null, { timeout: 120000 });
    await s.set(page); await page.waitForTimeout(2500);
    await page.waitForFunction(() => sim.live.done || sim.live.frames >= 200, null, { timeout: 60000 }).catch(() => console.log(name, 'is still changing'));
    const path = join(OUT, `${name}.jpg`); await page.screenshot({ path, type: 'jpeg', quality: 86 });
    console.log(name, `${Math.round(statSync(path).size / 1024)} KB`, log.filter((l) => /^\[(error|pageerror)/.test(l)).slice(0, 2).join(' '));
  } finally { await close(); }
}
