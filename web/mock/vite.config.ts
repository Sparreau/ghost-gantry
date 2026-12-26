import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url)), three = resolve(here, 'node_modules/three');
export default defineConfig({
  root: here,
  resolve: {
    // web/src has no node_modules above it, so its imports of three are pointed at this one.
    alias: [
      { find: /^three(\/webgpu)?$/, replacement: `${three}/build/three.webgpu.js` },
      { find: 'three/tsl', replacement: `${three}/build/three.tsl.js` },
      { find: /^three\/addons\/(.*)$/, replacement: `${three}/examples/jsm/$1` },
    ],
  },
  build: { target: 'es2023', outDir: 'dist' },
  clearScreen: false,
});
