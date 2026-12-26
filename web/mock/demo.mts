// The demo page and the mock simulator on one port: node demo.mts, then http://127.0.0.1:18102/
//
//   --layer 40         start partway through the print
//   --stage Leveling   start where a stage begins (Heating, Leveling, Printing)
//   --speed 2          run simulated time faster
//   --port 18102
//   --structure file   use this structure.json, whatever the simulator's is called
//
// The page draws the model its simulator names in `hello`: the structure file in catalog/ with that
// name, and its .glb files from local/models. ?url=ws://127.0.0.1:28200/state shows a real simulator, and
// ?quick=voron-24/cube-40x30 a quick look from local/quicklook. Making a new one needs firmware/quicklook's
// own programs built in this checkout, or DW_SIMD_TARGET naming the volume of one that has them.
import { createReadStream, existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { localFiles } from '../server/local-files.ts';
import { quickLook } from '../server/quicklook.ts';
import { MockServer, type MockServerOptions } from './server.mts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** The main checkout's folder for big files, wherever this worktree is. */
export const LOCAL = [join(ROOT, 'local'), join(ROOT, '../../local')].find((d) => existsSync(join(d, 'models'))) ?? join(ROOT, 'local');

/** The structure file whose printer has this name. */
export function findStructure(name: string): string | undefined {
  const files = [...globSync('catalog/*/structure*.json', { cwd: ROOT }).map((f) => join(ROOT, f)), ...globSync('structure*.json', { cwd: join(LOCAL, 'models') }).map((f) => join(LOCAL, 'models', f))];
  return files.filter((f) => !f.endsWith('.schema.json')).find((f) => { const s = JSON.parse(readFileSync(f, 'utf8')); return s.printer === name && (s.model?.files ?? []).every((m: string) => existsSync(join(LOCAL, 'models', m))); });
}

/** Structures and models. True if it was asked for one. */
function serveModel(req: IncomingMessage, res: ServerResponse, override?: string): boolean {
  const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname), [, kind, name] = path.split('/');
  if (kind !== 'structure' && kind !== 'models') return false;
  const file = kind === 'models' ? join(LOCAL, 'models', basename(name ?? '')) : override ?? findStructure(name);
  if (!file || !existsSync(file)) { res.statusCode = 404; res.end(); return true; }
  res.setHeader('content-type', kind === 'models' ? 'model/gltf-binary' : 'application/json'); res.setHeader('content-length', statSync(file).size);
  createReadStream(file).pipe(res);
  return true;
}

/** `idle`: without the mock simulator, for a page that shows something else. */
export async function startDemo(options: MockServerOptions & { port?: number; model?: string; idle?: boolean } = {}): Promise<{ url: string; mock: MockServer; http: Server; close(): Promise<void> }> {
  const port = options.port ?? 18102, http = createHttp(), printers = globSync('*/host.toml', { cwd: join(ROOT, 'printers') }).map((f) => dirname(f)), quick = quickLook({ root: ROOT, local: LOCAL, printers });
  const vite = await createServer({
    configFile: fileURLToPath(new URL('vite.config.ts', import.meta.url)), logLevel: 'warn', appType: 'spa',
    server: { middlewareMode: true, host: '127.0.0.1', hmr: { server: http, path: '/hmr' }, fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] } },
  });
  const files = localFiles(LOCAL, [join(LOCAL, 'quicklook')]), own: [string, (req: IncomingMessage, res: ServerResponse) => unknown][] = [['/local', files], ['/quicklook', quick.handle]];
  http.on('request', (req, res) => {
    for (const [at, handle] of own) if (req.url!.startsWith(`${at}/`)) { req.url = req.url!.slice(at.length); void handle(req, res); return; }
    if (!serveModel(req, res, options.model)) vite.middlewares(req, res);
  });
  const mock = new MockServer(options);
  mock.attach(http);
  await new Promise<void>((ok, bad) => { http.once('error', bad); http.listen(port, '127.0.0.1', ok); });
  if (!options.idle) mock.start();
  return {
    url: `http://127.0.0.1:${port}/`, mock, http,
    async close() { quick.close(); mock.stop(); await vite.close(); http.closeAllConnections(); await new Promise((r) => http.close(r)); },
  };
}

if (import.meta.main) {
  const arg = (name: string, d: number) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? d : Number(process.argv[i + 1]); };
  const at = process.argv.indexOf('--stage'), file = process.argv.indexOf('--structure');
  const demo = await startDemo({ port: arg('port', 18102), stage: at < 0 ? undefined : process.argv[at + 1], layer: arg('layer', 0), speed: arg('speed', 1), model: file < 0 ? undefined : process.argv[file + 1], log: console.log });
  console.log(`demo: ${demo.url}`);
}
