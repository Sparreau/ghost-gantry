// Starts serve.ts with the settings from compose.yaml, and the printers that docker/bake.py found.
import { readFileSync } from 'node:fs';
import { serve } from './serve.ts';

const need = (name: string) => process.env[name] || (() => { throw new Error(`${name} isn't set`); })();
const origins = need('DW_ORIGINS').split(/[\s,]+/).filter(Boolean).map((o) => {
  if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(o)) throw new Error(`DW_ORIGINS: ${o} isn't like http://127.0.0.1:28000`);
  return new URL(o).origin;
});
// Each printer's container has the printer's name (docker/run.py).
const printers = Object.fromEntries((JSON.parse(readFileSync('/srv/page/printers.json', 'utf8')) as { id: string }[]).map(({ id: p }) => [p, {
  state: { host: p, port: 28200 }, moonraker: { host: p, port: 7125 }, control: { host: p, port: 28290 },
}]));
const server = serve({
  origins, printers, page: '/srv/page', mainsail: '/srv/mainsail', catalog: '/srv/catalog', local: '/files',
  quicklook: { host: 'quicklook', port: 8080 }, 
});
server.listen(8080, () => console.log(`The workshop answers for ${origins.join(' and ')}`));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => { server.close(() => process.exit(0)); server.closeAllConnections(); setTimeout(() => process.exit(0), 500); });
