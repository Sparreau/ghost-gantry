import { defineConfig, type Plugin } from 'vite';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { localFiles } from './server/local-files.ts';
import { quickLook } from './server/quicklook.ts';

// Big and downloaded files live in the main checkout's local/, which git ignores and every
// worktree shares. The page reads them at /local/..., and only from the folders listed here. This
// worktree's own catalog/ is at /catalog/...
const localFolder = () => resolve(execSync('git rev-parse --path-format=absolute --git-common-dir', { encoding: 'utf8' }).trim(), '..', 'local');
const CATALOG = resolve(import.meta.dirname, '..', 'catalog');

// The simulated printers' Moonrakers, passed on through the page's own address because browsers
// don't let a page talk to another port that hasn't agreed to it. Only this PC, and only requests
// from this page: another site open in the browser mustn't start prints.
const MOONRAKERS: Record<string, number> = { 'voron-24': 27125, 'ten-color': 27127 };
const proxy = Object.fromEntries(Object.entries(MOONRAKERS).map(([id, port]) => [`/moonraker/${id}/`, {
  target: `http://127.0.0.1:${port}`,
  rewrite: (path: string) => path.slice(`/moonraker/${id}`.length),
  configure: (p: any) => p.on('proxyReq', (out: any) => out.removeHeader('origin')),
  bypass: (req: any) => {
    const from = req.headers['sec-fetch-site'], origin = req.headers.origin;
    if ((from && from !== 'same-origin') || (origin && origin !== `http://${req.headers.host}`)) return false;
  },
}]));

function local(): Plugin {
  const use = (server: { middlewares: any; httpServer?: any }) => {
    const LOCAL = localFolder(), READABLE = ['models', 'beads', 'catalog', 'quicklook'].map((f) => resolve(LOCAL, f));
    server.middlewares.use('/local', localFiles(LOCAL, READABLE, [READABLE[2]]));
    server.middlewares.use('/catalog', localFiles(CATALOG, [CATALOG]));
    // Makes a quick look of a file the user picks. See server/quicklook.ts.
    const quick = quickLook({ root: resolve(import.meta.dirname, '..'), local: LOCAL });
    server.middlewares.use('/quicklook', quick.handle);
    server.httpServer?.once('close', quick.close);
  };
  return { name: 'local-files', configureServer: use, configurePreviewServer: use };
}

export default defineConfig({
  plugins: [local()],
  // One copy of three.js: the libraries that import plain `three` get the WebGPU build too.
  resolve: { alias: [{ find: /^three$/, replacement: 'three/webgpu' }] },
  server: { host: '127.0.0.1', port: 28101, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port: 28101, strictPort: true, proxy },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
  optimizeDeps: { include: ['three/webgpu', 'three/tsl', 'three-mesh-bvh', 'three-gpu-pathtracer', 'three-gpu-pathtracer/webgpu'], exclude: ['three-mesh-bvh/worker'] },
});
