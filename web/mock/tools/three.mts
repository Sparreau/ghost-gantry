// Lets Node run web/src/rig/three, which has no node_modules above it:
// node --import ./tools/three.mts --test rig.test.mts
import { registerHooks } from 'node:module';
const here = new URL('../package.json', import.meta.url).href;
registerHooks({ resolve: (id, context, next) => (id === 'three' || id.startsWith('three/') ? next(id, { ...context, parentURL: here }) : next(id, context)) });
