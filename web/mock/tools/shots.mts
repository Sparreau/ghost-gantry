// Takes screenshots of the demo in the installed Chrome with a throwaway profile and the real
// graphics card. Pictures go to local/shots/live in the main checkout (not in git).
//
//   node tools/shots.mts [--layer 12] [--out name] [--view "A drive"]... [--size 1600x1000]
//                        [--stage Leveling] [--wait 5] [--bare] [--query show=velocity]
//                        [--seq "A drive" --step 0.0005 --frames 6 --back 2]  [--time 10]
//                        [--url ws://127.0.0.1:28200/state] [--structure file] [--hide "pattern"]
//                        [--quick voron-24/cube-40x30 [--at 1500]] [--scrub 4] [--kinds]
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { gpuLock, LOCAL } from '../../bench/tools/local.mts';
import { startDemo } from '../demo.mts';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const all = (name: string) => process.argv.flatMap((a, i) => (a === `--${name}` ? [process.argv[i + 1]] : []));
const one = (name: string, d: string) => all(name)[0] ?? d;
const out = join(LOCAL, 'shots', 'live', one('out', 'latest'));
const [W, H] = one('size', '1600x1000').split('x').map(Number);
mkdirSync(out, { recursive: true });

const release = await gpuLock('live shots'); // first, so the job doesn't run on while this waits
const demo = await startDemo({ port: Number(one('port', '18102')), layer: all('stage').length ? 0 : Number(one('layer', '12')), stage: all('stage')[0], model: all('structure')[0], idle: all('quick').length > 0 });
const profile = mkdtempSync(join(tmpdir(), 'gg-live-'));
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true, userDataDir: profile, defaultViewport: { width: W, height: H, deviceScaleFactor: 1 }, protocolTimeout: 120_000,
  args: ['--no-first-run', '--no-default-browser-check', '--mute-audio', '--force_high_performance_gpu', '--enable-unsafe-webgpu', `--window-size=${W},${H}`],
});
let failed = 0;
try {
  const page = (await browser.pages())[0];
  page.on('pageerror', (e) => { failed++; console.error('page error:', String((e as Error).stack ?? e).slice(0, 1500)); });
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warn') { if (/powerPreference/.test(m.text())) return; if (m.type() === 'error') failed++; console.error(`${m.type()}:`, m.text().slice(0, 2500)); } });
  await page.goto(`${demo.url}?${process.argv.includes('--bare') ? 'bare&' : ''}${all('url').length ? `url=${encodeURIComponent(one('url', ''))}&` : ''}${all('quick').length ? `quick=${one('quick', '')}&` : ''}${one('query', '')}`, { waitUntil: 'load' });
  await page.waitForFunction('window.demo && window.demo.ready && window.demo.live.history && !window.demo.live.history.empty', { timeout: 110_000 });
  await new Promise((r) => setTimeout(r, 1500 + 1000 * Number(one('wait', '0'))));
  const run = <T,>(code: string) => page.evaluate(code) as Promise<T>;
  console.log('adapter:', await run('demo.stats().adapter'), JSON.stringify(await run('demo.loaded')));

  if (all('hide').length) await run(`demo.hide(${JSON.stringify(one('hide', ''))})`);
  if (all('quick').length) {
    await page.waitForFunction('demo.live.info.loaded === 1 && !demo.live.info.making', { timeout: 60_000 });
    console.log('read:', JSON.stringify(await run('demo.live.stats')));
    if (all('at').length) await run(`demo.live.playback.seek(${Number(one('at', '0'))}), demo.live.playback.pause()`);
    await new Promise((r) => setTimeout(r, 700));
  }
  if (process.argv.includes('--kinds')) await run("demo.beads.colorBy('kind')");
  const save = async (name: string) => { const f = join(out, `${name.replace(/\W+/g, '-').toLowerCase()}.png`); await page.screenshot({ path: f as `${string}.png` }); console.log(f); };
  for (const v of all('view')) { await run(`demo.look(${JSON.stringify(v)})`); await new Promise((r) => setTimeout(r, 400)); await save(v); }
  // The same moment, moved on by `step` a picture: what the page draws in slow motion or live.
  for (const v of all('seq')) {
    const step = Number(one('step', '0.0005')), n = Number(one('frames', '6'));
    await run(`demo.hold(true); demo.look(${JSON.stringify(v)})`);
    const range = await run<{ newest: number }>('demo.range()'), at = one('at', ''), t0 = at === 'tap' ? (await run<{ t: number }>('demo.tapped()')).t - (n - 1) * step : at ? Number(at) : range.newest - Number(one('back', '2'));
    for (let i = 0; i < n; i++) { console.log(JSON.stringify(await run(`demo.at(${t0 + i * step}, ${step})`))); await save(`${v} ${step} ${i}`); }
    await run('demo.hold(false)');
  }
  if (all('scrub').length) console.log('scrubbing:', JSON.stringify(await run(`demo.scrub(${Number(one('scrub', '4'))})`), null, 1));
  const seconds = Number(one('time', '0'));
  if (seconds) {
    for (const v of ['Whole printer', 'A drive', 'Toolhead']) {
      await run(`demo.look(${JSON.stringify(v)})`); await new Promise((r) => setTimeout(r, 500)); await run('demo.clear()'); await new Promise((r) => setTimeout(r, seconds * 1000));
      const s = await run<{ cost: number[]; gaps: number[]; triangles: number; calls: number }>('demo.stats()');
      const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * p)] ?? 0, mean = s.cost.reduce((a, b) => a + b, 0) / s.cost.length;
      console.log(`${v}: rig update mean ${mean.toFixed(3)} ms, 99% ${q(s.cost, 0.99).toFixed(2)}, worst ${q(s.cost, 1).toFixed(2)}; frame gap median ${q(s.gaps, 0.5).toFixed(2)} ms, 99% ${q(s.gaps, 0.99).toFixed(2)}; ${s.triangles.toLocaleString('en-US')} triangles, ${s.calls} draws; ${s.cost.length} frames`);
    }
  }
} finally {
  await browser.close().catch(() => {});
  release();
  await demo.close();
  for (let i = 0; i < 10; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 300)); } }
}
process.exit(failed ? 1 : 0);
