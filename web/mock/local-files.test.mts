// The page's file server: parts of files, and nothing outside its folders.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { localFiles, partOf } from '../server/local-files.ts';

let root = '', server: Server, port = 0;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'gg-files-'));
  for (const d of ['open', 'open/deep', 'shut', 'open-too']) mkdirSync(join(root, d)); mkdirSync(join(root, 'open/listed/parts'), { recursive: true }); writeFileSync(join(root, 'open/listed/parts/one.json'), '1');
  symlinkSync(join(root, 'shut'), join(root, 'open/listed/way-out'), 'junction');
  writeFileSync(join(root, 'open/ten.bin'), '0123456789'); writeFileSync(join(root, 'open/deep/a b.json'), '{}'); writeFileSync(join(root, 'open/none.bin'), '');
  for (const f of ['shut/secret.txt', 'open-too/secret.txt', 'secret.txt']) writeFileSync(join(root, f), 'secret');
  symlinkSync(join(root, 'shut'), join(root, 'open/way-out'), 'junction');
  server = createServer(localFiles(root, [join(root, 'open')], [join(root, 'open/listed')]));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok)); port = (server.address() as AddressInfo).port;
});
after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });

/** As it's written: fetch would tidy up a path before sending it. */
const get = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; body: string; headers: Record<string, any> }>((ok, bad) => {
  const r = request({ port, host: '127.0.0.1', path, headers, method }, (a) => { let body = ''; a.on('data', (d) => (body += d)); a.on('end', () => ok({ status: a.statusCode!, body, headers: a.headers })); });
  r.on('error', bad); r.end();
});

test('a part of a file, or all of it', async () => {
  const whole = await get('/open/ten.bin');
  assert.deepEqual([whole.status, whole.body, whole.headers['accept-ranges'], whole.headers['content-length']], [200, '0123456789', 'bytes', '10']);
  for (const [range, body, where] of [['bytes=2-4', '234', '2-4'], ['bytes=7-', '789', '7-9'], ['bytes=-3', '789', '7-9'], ['bytes=8-99', '89', '8-9'], ['bytes=0-0', '0', '0-0'], ['bytes=-99', '0123456789', '0-9'], ['Bytes = 1 - 2', '12', '1-2']]) {
    const r = await get('/open/ten.bin', { range });
    assert.deepEqual([r.status, r.body, r.headers['content-range'], r.headers['content-length']], [206, body, `bytes ${where}/10`, String(body.length)], range);
  }
  const head = await get('/open/ten.bin', { range: 'bytes=2-4' }, 'HEAD');
  assert.deepEqual([head.status, head.body, head.headers['content-length']], [206, '', '3']);
  assert.equal((await get('/open/deep/a%20b.json')).headers['content-type'], 'application/json');
  assert.deepEqual([(await get('/open/none.bin')).status, (await get('/open/none.bin')).body], [200, '']);
});

test('a range that is bad or out of reach gets no data', async () => {
  for (const range of ['bytes=10-', 'bytes=10-12', 'bytes=99-100', 'bytes=5-2', 'bytes=-0', 'bytes=-', 'bytes=', 'bytes=a-b', 'bytes=1-2,4-5', 'bytes=1.5-3', 'bytes=0x1-3', 'bytes=1--2', 'bytes=99999999999999999999-']) {
    const r = await get('/open/ten.bin', { range });
    assert.deepEqual([r.status, r.body, r.headers['content-range']], [416, '', 'bytes */10'], range);
  }
  assert.equal((await get('/open/none.bin', { range: 'bytes=0-0' })).status, 416);
  // A unit nobody knows is no range at all.
  assert.equal((await get('/open/ten.bin', { range: 'lines=1-2' })).body, '0123456789');
  assert.deepEqual([partOf(undefined, 10), partOf('bytes=3-3', 10), partOf('bytes=3-3', 3)], [null, { from: 3, to: 3 }, false]);
});

test('parts of a file that was changed in between are never mixed', async () => {
  const tag = (await get('/open/ten.bin', { range: 'bytes=0-1' })).headers.etag;
  assert.equal((await get('/open/ten.bin', { range: 'bytes=2-3', 'if-range': tag })).status, 206);
  assert.deepEqual([(await get('/open/ten.bin', { range: 'bytes=2-3', 'if-range': '"another"' })).body], ['0123456789']);
  assert.equal((await get('/open/ten.bin', { 'if-none-match': tag })).status, 304);
});

test('only folders meant for it are listed', async () => {
  const r = await get('/open/listed/parts');
  assert.deepEqual([r.status, r.body, r.headers['content-type']], [200, '["one.json"]', 'application/json']);
  assert.equal((await get('/open/listed/parts/one.json')).body, '1');
  for (const path of ['/open', '/open/deep', '/open/listed', '/open/listed/way-out', '/open/listed/../deep', '/shut']) assert.equal((await get(path)).status, 404, path);
});

test('nothing outside the folders, whatever the path says', async () => {
  const ways = ['/secret.txt', '/shut/secret.txt', '/open/../shut/secret.txt', '/open/%2e%2e/shut/secret.txt', '/open/..%2fshut%2fsecret.txt', '/open/..%5cshut%5csecret.txt', '/open\\..\\shut\\secret.txt', '/open-too/secret.txt', '/open/way-out/secret.txt',
    '//shut/secret.txt', '/open/ten.bin::$DATA', '/open/ten.bin%00.json', `/${encodeURIComponent(join(root, 'shut/secret.txt'))}`, '/open', '/open/', '/open/deep', '/open/%', '/open/nothing.bin', '/'];
  for (const way of ways) for (const headers of [{}, { range: 'bytes=0-3' }] as Record<string, string>[]) {
    const r = await get(way, headers);
    assert.deepEqual([r.status, r.body], [404, ''], way);
  }
  assert.equal((await get('/open/ten.bin', {}, 'POST')).status, 405);
  assert.equal((await get('/open/ten.bin')).status, 200, 'and it still answers');
});
