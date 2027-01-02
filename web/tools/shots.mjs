// Takes screenshots of the page with the installed Chrome and the real graphics card.
//   node tools/shots.mjs <out folder> <script.mjs>      the script gets (page, helpers)
//   node tools/shots.mjs <out folder>                   the standard views
import { chromium } from 'playwright-core';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gpuLock } from '../bench/tools/local.mts';

const CHROME = process.env.CHROME ?? (process.platform === 'linux' ? '/usr/bin/google-chrome'
  : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'C:/Program Files/Google/Chrome/Application/chrome.exe');
/** `PAGE` is another copy of the page. `scale` is Windows' scaling, so 2752x1152 at 1.25 is a 3440x1440 screen. */
export async function open({ url = process.env.PAGE ?? 'http://127.0.0.1:28101/', width = 2560, height = 1440, scale = 1, query = '', uncapped = false, bare = true, onload = null, before = null } = {}) {
  const letGo = await gpuLock('page pictures');
  let ctx, profile;
  const close = async () => {
    try { await ctx?.close(); }
    finally {
      letGo();
      if (profile) try { rmSync(profile, { recursive: true, force: true }); } catch {}
    }
  };
  try {
    profile = mkdtempSync(join(tmpdir(), 'gg-scene-'));
    const args = ['--enable-gpu', ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : process.platform === 'linux' ? ['--enable-features=Vulkan'] : []), '--enable-unsafe-webgpu', '--force-high-performance-gpu', '--hide-scrollbars'];
    if (uncapped) args.push('--disable-frame-rate-limit', '--disable-gpu-vsync', '--enable-webgpu-developer-features');
    ctx = await chromium.launchPersistentContext(profile, {
      executablePath: CHROME, headless: true, viewport: { width, height }, deviceScaleFactor: scale, args,
      ignoreDefaultArgs: ['--disable-gpu', '--enable-unsafe-swiftshader'],
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const log = [];
    page.on('console', (m) => { const t = `[${m.type()}] ${m.text()}`; log.push(t); if (m.type() === 'error') console.log(t.slice(0, 1500)); });
    const seen = new Set();
    page.on('pageerror', (e) => { const t = String(e); log.push(`[pageerror] ${t}`); if (!seen.has(t)) { seen.add(t); console.log('pageerror', (e.stack ?? t).slice(0, 1600)); } });
    // Answer the dev server's live-reload socket ourselves, so editing files can't restart the page mid-shot.
    // Only that one: in the app, a printer's state comes from the same address.
    await page.routeWebSocket(new RegExp(`^${url.replace(/^http/, 'ws')}(\\?|$)`), () => {});
    await before?.(page);
    await page.goto(url + query);
    await onload?.(page);
    try {
      await page.waitForFunction(() => window.sim?.ready, null, { timeout: 120000 });
      await page.evaluate((bare) => { if (bare) window.sim.ui.hideAll(true); return window.sim.indexed; }, bare);
    } catch (e) { console.log(log.join('\n').slice(0, 6000)); await page.screenshot({ path: 'boot-failure.png' }).catch(() => {}); throw e; }
    return { page, log, close };
  } catch (error) { await close(); throw error; }
}

/** Points the camera, waits until the picture has settled, and saves it. */
export async function shot(page, file, view, { frames = 200, timeout = 90000 } = {}) {
  await page.evaluate((v) => {
    const s = window.sim;
    if (!v) { s.live.disturb(); return; }
    if (v.name) { s.setView(v.name); return; }
    s.controls.target.set(...v.target); s.camera.position.set(...v.from);
    if (v.fov) { s.camera.fov = v.fov; s.camera.updateProjectionMatrix(); }
    s.controls.update(); s.refocus(true); s.live.disturb();
    if (v.focus) s.live.focus.value = v.focus;
  }, view);
  await page.waitForFunction((n) => window.sim.live.frames >= n || window.sim.live.done, frames, { timeout });
  await page.screenshot({ path: file });
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const out = resolve(process.argv[2] ?? 'shots'); mkdirSync(out, { recursive: true });
  const script = process.argv[3];
  const s = await open();
  try {
    if (script) await (await import(pathToFileURL(resolve(script)).href)).default(s.page, { shot, out, log: s.log });
    else for (const v of await s.page.evaluate(() => window.sim.views ?? [])) await shot(s.page, join(out, `${v}.png`), { name: v });
  } finally { await s.close(); }
}
