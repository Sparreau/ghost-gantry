// Opens the bench page in the installed Chrome with a throwaway profile and the real graphics card,
// and closes everything it opened.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { createServer } from 'vite';

export const CHROME = process.env.CHROME ?? (process.platform === 'linux' ? '/usr/bin/google-chrome'
  : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
export { LOCAL, gpuLock } from './local.mts';

export function gpuMemoryMiB(): number {
  const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits']);
  return parseInt(out.toString(), 10);
}

export interface Session { browser: Browser; page: Page; url: string; close(): Promise<void> }

/** `web`: serves the pages under web/ instead of the bench. */
export async function open(o: { headed?: boolean; vsync?: boolean; width?: number; height?: number; web?: boolean } = {}): Promise<Session> {
  const root = fileURLToPath(new URL(o.web ? '../../' : '../', import.meta.url));
  const port = o.web ? 28104 : 28100;
  const server = await createServer({
    root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', server: { port, strictPort: true, proxy: {} },
  });
  await server.listen();
  const width = o.width ?? 2560;
  const height = o.height ?? 1440;
  const profile = mkdtempSync(join(tmpdir(), 'gg-beads-'));
  let browser: Browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: !o.headed,
      userDataDir: profile,
      defaultViewport: { width, height, deviceScaleFactor: 1 },
      protocolTimeout: 600_000,
      args: [
        ...(process.platform === 'linux' ? ['--enable-gpu', '--enable-unsafe-webgpu', '--enable-features=Vulkan'] : []),
        '--no-first-run', '--no-default-browser-check', '--mute-audio',
        '--enable-webgpu-developer-features', '--force_high_performance_gpu',
        `--window-size=${width},${height}`, '--force-device-scale-factor=1',
        ...(o.vsync ? [] : ['--disable-gpu-vsync', '--disable-frame-rate-limit']),
        ...(o.headed ? ['--window-position=0,0', '--kiosk'] : []),
      ],
    });
  } catch (e) {
    await server.close();
    rmSync(profile, { recursive: true, force: true });
    throw e;
  }
  const page = (await browser.pages())[0] ?? (await browser.newPage());
  page.on('pageerror', (e) => console.error('page error:', String((e as Error).stack ?? e).slice(0, 1500)));
  page.on('console', (m) => {
    if (/powerPreference|status of 404/.test(m.text())) return;
    if (m.type() === 'error' || m.type() === 'warn') console.error(`${m.type()}:`, m.text().slice(0, 1500));
  });
  return {
    browser, page, url: `http://127.0.0.1:${port}/`,
    async close() {
      await browser.close().catch(() => {});
      await server.close();
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(profile, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    },
  };
}

export async function ready(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction('window.bench && window.bench.ready', { timeout: 120_000 });
  const a = await page.evaluate(() => window.bench.adapter);
  if (process.env.GG_REQUIRE_4070 && (!/nvidia/i.test(a.vendor) || !/4070/.test(a.description))) {
    throw new Error(`not the RTX 4070: ${JSON.stringify(a)}`);
  }
}
