// Quick look as a service of its own in the app (docker/Dockerfile). Only serve.ts can reach it, and has
// already checked who's asking.
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { quickLook } from './quicklook.ts';

const inside = '/srv/firmware/quicklook/inside.py';
const printers = (JSON.parse(readFileSync('/srv/prepared/printers.json', 'utf8')) as { id: string }[]).map((p) => p.id);
// One that was under way when the app stopped won't be finished. This also empties /scratch.
const cleanup = spawnSync('python3', [inside, '--clean', ...printers], { stdio: 'inherit' });
if (cleanup.status !== 0) throw cleanup.error ?? new Error("Quick Look startup cleanup failed");
const quick = quickLook({ root: '/srv', local: '/files', uploads: '/scratch/uploads', printers, allowed: () => true, command: (printer, file) => ['python3', [inside, printer, file]] });
const server = createServer((req, res) => {
  if (req.url === '/health') { res.end('ok'); return; }
  void quick.handle(req, res);
});
server.requestTimeout = 0; server.keepAliveTimeout = 180_000;
server.listen(8080, () => console.log(`Quick look, for ${printers.join(', ')}`));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => { quick.close(); setTimeout(() => process.exit(0), 3000).unref(); server.close(() => process.exit(0)); server.closeAllConnections(); });
