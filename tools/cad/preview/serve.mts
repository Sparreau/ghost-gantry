// What preview.mts and hidden.mts share: a local server for this folder's pages and the models, and
// a hidden Chrome that waits its turn for the graphics card. Needs "npm ci" in web/mock.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
export const root = resolve(here, '../../..');
export const local = process.env.DW_LOCAL ?? join(resolve(root, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()), '..', 'local');
const mock = join(root, 'web/mock'), need = createRequire(join(mock, 'package.json'));
const load = (name: string) => import(pathToFileURL(need.resolve(name)).href);
export const arg = (name: string, d = '') => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? d : process.argv[i + 1]; };

/** Serves this folder on 127.0.0.1, with `files` at their own paths and the models at /models/. */
export async function serve(port: number, files: Record<string, string> = {}): Promise<() => Promise<void>> {
  const { createServer } = await load('vite'), { default: base } = await import(pathToFileURL(join(mock, 'vite.config.ts')).href);
  const http = createHttp();
  const vite = await createServer({ ...base, configFile: false, root: here, cacheDir: join(mock, 'node_modules/.vite-cad'), logLevel: 'warn', appType: 'spa',
    server: { middlewareMode: true, host: '127.0.0.1', hmr: { server: http, path: '/hmr' }, fs: { allow: [root] } } });
  http.on('request', (req, res) => {
    const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
    const file = files[path] ?? (path.startsWith('/models/') ? join(local, 'models', basename(path)) : '');
    if (!file) return vite.middlewares(req, res);
    if (!existsSync(file)) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-length', statSync(file).size); createReadStream(file).pipe(res);
  });
  await new Promise<void>((ok, bad) => { http.once('error', bad); http.listen(port, '127.0.0.1', ok); });
  return async () => { await vite.close(); http.closeAllConnections(); http.close(); };
}

/** Opens a page in a hidden Chrome while holding local/gpu.lock. Returns the number of page errors. */
export async function browse(url: string, use: (page: any) => Promise<void>): Promise<number> {
  const lock = join(local, 'gpu.lock'); mkdirSync(local, { recursive: true });
  for (let told = false; ;) {
    if (!existsSync(lock) || Date.now() - statSync(lock).mtimeMs > 20 * 60_000) {
      try { rmSync(lock, { force: true }); writeFileSync(lock, `cad preview ${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx' }); break; } catch { /* someone was quicker */ }
    }
    if (!told) { console.log('waiting for the graphics card (gpu.lock)'); told = true; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  const { default: puppeteer } = await load('puppeteer-core');
  const profile = mkdtempSync(join(tmpdir(), 'gg-cad-')), [W, H] = arg('window', '1600x1000').split('x').map(Number);
  let browser: any, failed = 0;
  try {
    browser = await puppeteer.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true, userDataDir: profile, defaultViewport: { width: W, height: H, deviceScaleFactor: 1 }, protocolTimeout: 180_000,
      args: ['--no-first-run', '--no-default-browser-check', '--mute-audio', '--force_high_performance_gpu', '--enable-unsafe-webgpu', `--window-size=${W},${H}`] });
    const page = (await browser.pages())[0];
    page.on('pageerror', (e: any) => { failed++; console.error('page error:', String(e.stack ?? e).slice(0, 1500)); });
    page.on('console', (m: any) => { if (m.type() === 'error') { failed++; console.error('error:', m.text().slice(0, 1500)); } });
    await page.goto(url, { waitUntil: 'load' });
    await use(page);
  } finally {
    await browser?.close().catch(() => {}); rmSync(lock, { force: true });
    for (let i = 0; i < 10; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 300)); } }
  }
  return failed;
}
