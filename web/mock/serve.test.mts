// The workshop's own server, with stand-ins for a printer and for quick look.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { serve } from '../server/serve.ts';
import { troubleOf } from '../src/app/printers.ts';

const SITE = 'https://workshop.example.com', HOST = 'workshop.example.com';
let root = '', app: Server, port = 0;
const seen: { at: string; path: string; headers: IncomingHttpHeaders; bytes: number }[] = [], servers: Server[] = [];
const state: Record<string, unknown> = { wanted: true, answers: true, klipper: 'ready', print: { state: 'standby', filename: '' } };
const listen = async (s: Server) => { servers.push(s); await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok)); return { host: '127.0.0.1', port: (s.address() as AddressInfo).port }; };
/** A program inside the app. It answers with its name, and remembers what it was asked. */
const inner = async (at: string) => {
  const s = createServer((req, res) => {
    let bytes = 0; req.on('data', (d) => (bytes += d.length)); req.on('end', () => {
      seen.push({ at, path: `${req.method} ${req.url}`, headers: req.headers, bytes });
      if (req.url === '/status') { res.end(JSON.stringify(state)); return; }
      res.writeHead(at === 'moonraker' && req.url === '/api/files/local' ? 201 : 200, { 'X-Own': at }); res.end(at);
    });
  });
  new WebSocketServer({ server: s }).on('connection', (w, req) => { seen.push({ at, path: `WS ${req.url}`, headers: req.headers, bytes: 0 }); w.send(`hello from ${at}`); w.on('message', (m, binary) => w.send(m, { binary })); });
  return listen(s);
};

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'gg-serve-'));
  const put = (name: string, text: string) => { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), text); };
  put('page/index.html', 'the page'); put('page/assets/a.js', 'code'); put('mainsail/voron-24/index.html', 'its mainsail'); put('mainsail/voron-24/assets/m.js', 'mainsail code');
  put('catalog/c.json', '{}'); put('files/models/m.glb', '0123456789'); put('files/run/secret', 'no'); put('status.json', '{}'); put('page/orca/SIM-voron-24.json', '{"a":1}');
  const [moonraker, simd, control, quicklook] = await Promise.all(['moonraker', 'simd', 'control', 'quicklook'].map(inner));
  app = serve({ origins: [SITE], page: join(root, 'page'), mainsail: join(root, 'mainsail'), catalog: join(root, 'catalog'), local: join(root, 'files'), quicklook,
    printers: { 'voron-24': { moonraker, state: simd, control }, 'voron-gone': { moonraker: { host: '127.0.0.1', port: 1 }, state: simd, control: { host: '127.0.0.1', port: 1 } } } });
  port = (await listen(app)).port;
});
after(() => { for (const s of servers) { s.close(); s.closeAllConnections(); } rmSync(root, { recursive: true, force: true }); });

const ask = (path: string, headers: Record<string, string> = {}, method = 'GET', body = '') => new Promise<{ status: number; text: string; headers: IncomingHttpHeaders }>((ok, bad) => {
  const r = request({ host: '127.0.0.1', port, path, method, headers: { host: HOST, ...(body ? { 'content-length': String(body.length) } : {}), ...headers } }, (a) => { let text = ''; a.on('data', (d) => (text += d)); a.on('end', () => ok({ status: a.statusCode!, text, headers: a.headers })); });
  r.on('error', bad); r.end(body);
});
const own = { origin: SITE, 'sec-fetch-site': 'same-origin' }, other = { origin: 'https://other.example.com', 'sec-fetch-site': 'same-site' };

test('the page, its files, the catalog and the big files, and nothing beside them', async () => {
  assert.equal((await ask('/')).text, 'the page');
  assert.match((await ask('/')).headers['content-security-policy'] as string, /connect-src 'self'/);
  assert.equal((await ask('/assets/a.js')).headers['content-type'], 'text/javascript');
  assert.equal((await ask('/catalog/c.json')).text, '{}');
  const part = await ask('/local/models/m.glb', { range: 'bytes=2-4' });
  assert.deepEqual([part.status, part.text, part.headers['content-range']], [206, '234', 'bytes 2-4/10']);
  for (const path of ['/local/run/secret', '/local/../status.json', '/%2e%2e/status.json', '/nothing.js', '/sim/voron-none/', '/state/voron-24']) assert.equal((await ask(path)).status, 404, path);
});

test('a request for another address is refused, except for Docker\u2019s own check', async () => {
  for (const host of ['rebound.example.org', '192.0.2.7:8080', '']) for (const path of ['/', '/sim/voron-24/server/info']) assert.equal((await ask(path, { host })).status, 421);
  assert.equal((await ask('/health', { host: '127.0.0.1:8080' })).status, 200);
});

test('Mainsail and Moonraker share one address, and Moonraker only hears who asks from this server', async () => {
  assert.equal((await ask('/sim/voron-24')).headers.location, '/sim/voron-24/');
  assert.equal((await ask('/sim/voron-24/')).text, 'its mainsail');
  assert.equal((await ask('/sim/voron-24/config')).text, 'its mainsail');
  assert.equal((await ask('/sim/voron-24/assets/m.js')).text, 'mainsail code');
  const r = await ask('/sim/voron-24/printer/info?a=b%20c', { ...own, 'x-real-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1', referer: SITE });
  assert.deepEqual([r.text, r.headers['x-own']], ['moonraker', 'moonraker']);
  const got = seen.findLast((s) => s.at === 'moonraker')!;
  assert.equal(got.path, 'GET /printer/info?a=b%20c');
  assert.deepEqual(['origin', 'x-real-ip', 'x-forwarded-for', 'referer', 'sec-fetch-site'].filter((h) => h in got.headers), []);
});

test('OrcaSlicer, which isn\u2019t a browser, can upload', async () => {
  const r = await ask('/sim/voron-24/api/files/local', { 'content-type': 'multipart/form-data; boundary=x' }, 'POST', 'x'.repeat(300_000));
  assert.equal(r.status, 201);
  assert.deepEqual([seen.at(-1)!.path, seen.at(-1)!.bytes], ['POST /api/files/local', 300_000]);
});

test('another site\u2019s page may link here, but can\u2019t reach a printer', async () => {
  assert.equal((await ask('/', { 'sec-fetch-site': 'cross-site' })).status, 200);
  const before = seen.length;
  for (const [path, method] of [['/sim/voron-24/printer/gcode/script?script=G28', 'POST'], ['/sim/voron-24/server/info', 'GET'], ['/printers/voron-24/off', 'POST'], ['/quicklook/start', 'POST']])
    for (const from of [other, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }]) assert.equal((await ask(path, from as Record<string, string>, method)).status, 403, `${method} ${path}`);
  assert.equal(seen.length, before);
});

test('on and off, only by POST and only for a printer there is', async () => {
  assert.equal((await ask('/printers/voron-24/off', own, 'POST')).text, 'control');
  assert.equal(seen.at(-1)!.path, 'POST /off');
  assert.equal((await ask('/printers/voron-24/off', own)).status, 405);
  for (const path of ['/printers/voron-24/status', '/printers/voron-none/on', '/printers/__proto__/on']) assert.equal((await ask(path, own, 'POST')).status, 405, path);
});

test('quick look gets its own part of the path', async () => {
  assert.equal((await ask('/quicklook/older?printer=voron-24&name=a', own)).text, 'quicklook');
  assert.equal(seen.at(-1)!.path, 'GET /older?printer=voron-24&name=a');
});

test('a printer that\u2019s off says so and offers to start; one that\u2019s gone doesn\u2019t break the rest', async () => {
  Object.assign(state, { wanted: false, answers: false });
  const off = await ask('/sim/voron-24/'); assert.equal(off.status, 503); assert.match(off.text, /SIM voron-24 is off.*Start it/s);
  Object.assign(state, { wanted: true });
  assert.match((await ask('/sim/voron-24/')).text, /is starting/);
  Object.assign(state, { answers: true });
  const gone = await ask('/sim/voron-gone/server/info', own); assert.equal(gone.status, 502); assert.match(gone.text, /SIM voron-gone isn't running/);
  const all = JSON.parse((await ask('/workshop.json')).text);
  assert.deepEqual([all.printers['voron-24'].answers, all.printers['voron-gone'].answers], [true, false]);
});

test('the page says when the disk is full', async () => {
  const { disk } = JSON.parse((await ask('/workshop.json')).text);
  assert.ok(disk.free > 0 && disk.size > disk.free, 'the disk that holds the files');
  assert.equal(troubleOf({ disk: { free: 9e9, size: 50e9 } }), null);
  assert.match(troubleOf({ disk: { free: 1.24e9, size: 53.7e9 } })!, /disk is nearly full: 1\.2 GB of 54 left/);
  assert.match(troubleOf({ disk: { free: 0, size: 50e9 } })!, /disk is full: 0\.0 GB of 50 left/);
});

test('an OrcaSlicer preset is saved, not shown', async () => {
  const r = await ask('/orca/SIM-voron-24.json'); assert.deepEqual([r.text, r.headers['content-disposition']], ['{"a":1}', 'attachment']);
});
