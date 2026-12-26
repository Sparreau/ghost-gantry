import { createReadStream, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { LOCAL } from './tools/local.mts';

const here = fileURLToPath(new URL('.', import.meta.url));
// Converted prints live outside git. Only plain names are served, only from this folder.
const DATA = process.env.DW_BEADS_DIR ?? join(LOCAL, 'beads');

function data(): Plugin {
  return {
    name: 'bead-files',
    configureServer(server) {
      server.middlewares.use('/data/', (req, res) => {
        const name = decodeURIComponent((req.url ?? '').split('?')[0].slice(1));
        if (!/^[\w.-]+\.(beads|json)$/.test(name)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        try {
          const file = join(DATA, name);
          const size = statSync(file).size;
          res.setHeader('content-length', String(size));
          res.setHeader('content-type', file.endsWith('.json') ? 'application/json' : 'application/octet-stream');
          createReadStream(file, { highWaterMark: 4 << 20 }).pipe(res);
        } catch {
          res.statusCode = 404;
          res.end();
        }
      });
    },
  };
}

export default defineConfig({
  root: here,
  plugins: [data()],
  resolve: {
    alias: [
      { find: /^three$/, replacement: resolve(here, 'node_modules/three/build/three.webgpu.js') },
      { find: 'three/webgpu', replacement: resolve(here, 'node_modules/three/build/three.webgpu.js') },
      { find: 'three/tsl', replacement: resolve(here, 'node_modules/three/build/three.tsl.js') },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 28100,
    strictPort: true,
    fs: { allow: [resolve(here, '..')] },
  },
  clearScreen: false,
});
