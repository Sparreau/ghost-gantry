// Starting and stopping a quick look from the page, with a stand-in for quicklook.py.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeQuickLook } from '../src/quicklook/starter.ts';
import { fromThisPage, machineSha256, noRoom, quickLook, safeName, type Job } from '../server/quicklook.ts';

let local = '', server: Server, port = 0, quick: ReturnType<typeof quickLook>;
const ran: [string, string][] = [];
/** Does what quicklook_run.py does, as far as the server can see: says what it's making, works until it's
 * told to finish or its input closes, then prints where the result is, or says why there's none. */
const STAND_IN = `
  import fs from 'node:fs'; import path from 'node:path'; const [folder, file] = process.argv.slice(1), text = fs.readFileSync(file, 'utf8');
  const say = (o) => fs.writeFileSync(path.join(folder, 'index.json'), JSON.stringify({ results: [], making: null, failed: null, ...o }));
  if (text === 'refuse') { fs.mkdirSync(folder, { recursive: true }); say({ making: 'someone-elses' }); await new Promise((r) => setTimeout(r, 500)); console.error('quicklook: one is already running'); process.exit(1); }
  if (text === 'old') { console.log('building'); await new Promise((r) => setTimeout(r, 500)); console.error('quicklook: it couldn\\'t be built'); process.exit(1); }
  fs.mkdirSync(folder, { recursive: true }); say({ making: 'made' }); console.log('making made');
  fs.writeFileSync(path.join(folder, 'pid'), String(process.pid));
  const end = (code) => { say({}); process.exit(code); };
  if (text !== 'deaf') process.stdin.resume().on('end', () => { console.error('quicklook: stopped by hand'); end(1); });
  setInterval(() => { if (fs.existsSync(path.join(folder, 'finish'))) { console.log(path.join(folder, 'made.dwql')); end(0); } }, 20);
`;
before(async () => {
  local = mkdtempSync(join(tmpdir(), 'gg-start-'));
  quick = quickLook({ root: local, local, printers: ['voron-24', 'ten-color'], grace: 400, command: (printer, file) => { ran.push([printer, file]); return [process.execPath, ['--input-type=module', '-e', STAND_IN, join(local, 'quicklook', printer), file]]; } });
  server = createServer((req, res) => { void quick.handle(req, res); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok)); port = (server.address() as AddressInfo).port;
});
after(() => { quick.close(); server.close(); server.closeAllConnections(); rmSync(local, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const ask = (method: string, path: string, body = '', headers: Record<string, string> = {}) => new Promise<{ status: number; body: any }>((ok, bad) => {
  const own = { host: `127.0.0.1:${port}`, ...(method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-length': String(Buffer.byteLength(body)) } : {}) };
  const r = request({ port, host: '127.0.0.1', path, method, headers: { ...own, ...headers } }, (a) => { let text = ''; a.on('data', (d) => (text += d)); a.on('end', () => ok({ status: a.statusCode!, body: text ? JSON.parse(text) : null })); });
  r.on('error', bad); r.end(body);
});
const start = (printer: string, name: string, body = 'G28', headers = {}) => ask('POST', `/start?printer=${encodeURIComponent(printer)}`, body, { 'x-file-name': encodeURIComponent(name), ...headers });
const job = async () => (await ask('GET', '/job')).body as Job;
const cancel = async () => ask('POST', `/cancel?id=${(await job()).id}`);
const until = async (stage: string) => { for (const end = Date.now() + 8000; ; ) { const j = await job(); if (j?.stage === stage) return j; if (Date.now() > end) assert.fail(`waited 8 s for ${stage}, it's ${j?.stage}: ${j?.text}`); await new Promise((r) => setTimeout(r, 30)); } };
const uploads = () => (existsSync(join(local, 'run/quicklook-page')) ? readdirSync(join(local, 'run/quicklook-page')) : []);
const finish = (printer: string) => writeFileSync(join(local, 'quicklook', printer, 'finish'), '');

test('a file from the page is made, one at a time, and leaves nothing behind', async () => {
  assert.equal(await job(), null);
  const r = await start('voron-24', 'My part.gcode', 'G28\nG1 X10');
  assert.deepEqual([r.status, r.body.stage, r.body.file], [202, 'preparing', 'My part.gcode']);
  const [printer, file] = ran.at(-1)!;
  assert.deepEqual([printer, basename(file), readFileSync(file, 'utf8')], ['voron-24', 'My part.gcode', 'G28\nG1 X10']);
  assert.ok(file.startsWith(join(local, 'run', 'quicklook-page')));
  assert.equal((await until('working')).name, 'made');
  const second = await start('ten-color', 'other.gcode');
  assert.deepEqual([second.status, second.body.error, ran.length], [409, 'One is already being made: My part.gcode for SIM voron-24.', 1]);
  // The page asks before it sends anything: a browser that's cut off halfway doesn't hear why
  (globalThis as any).XMLHttpRequest = class { constructor() { throw new Error('it started to send'); } };
  await assert.rejects(makeQuickLook('ten-color', new Blob(['G28']), 'other.gcode', { service: `http://127.0.0.1:${port}` }), { message: 'One is already being made: My part.gcode for SIM voron-24.' });
  delete (globalThis as any).XMLHttpRequest;
  finish('voron-24'); assert.equal((await until('done')).name, 'made'); assert.deepEqual(uploads(), []);
  rmSync(join(local, 'quicklook/voron-24/finish'));
});

test('it says when the simulator has to be built first, and why that failed', async () => {
  await start('voron-24', 'a.gcode', 'old');
  for (const end = Date.now() + 8000; !(await job()).text; ) { assert.ok(Date.now() < end, 'it says nothing'); await new Promise((r) => setTimeout(r, 30)); }
  const j = await job(); assert.equal(j.stage, 'preparing'); assert.match(j.text!, /^Building the simulator first/);
  assert.equal((await until('failed')).text, 'it couldn\u2019t be built'.replace('\u2019', "'"));
});

test('it can be canceled at any stage, even if the program doesn\u2019t listen', async () => {
  for (const text of ['G28', 'deaf']) {
    await start('voron-24', 'a.gcode', text); await until('working');
    const pid = Number(readFileSync(join(local, 'quicklook/voron-24/pid'), 'utf8'));
    assert.equal((await ask('POST', '/cancel?id=stale')).status, 409);
    assert.equal((await cancel()).status, 200);
    assert.equal((await until('canceled')).text, null); assert.deepEqual(uploads(), []);
    await new Promise((ok) => setTimeout(ok, 100)); assert.throws(() => process.kill(pid, 0), `${text}: the program is gone`);
  }
  // While the file is still on its way.
  const r = request({ port, host: '127.0.0.1', path: '/start?printer=voron-24', method: 'POST', headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-length': '1000' } }), gone = new Promise((ok) => r.on('error', ok));
  r.write('G28'); await until('receiving'); await cancel(); await gone; await until('canceled'); assert.deepEqual(uploads(), []);
  const n = ran.length; assert.equal((await start('voron-24', 'b.gcode')).status, 202, 'and the next can start'); assert.equal(ran.length, n + 1);
  await until('working'); await cancel(); await until('canceled');
  assert.equal((await cancel()).status, 200, 'canceling nothing is fine');
});

test('a failure gives its reason', async () => {
  await start('voron-24', 'a.gcode', 'refuse');
  const refused = await until('failed');
  assert.deepEqual([refused.text, refused.name], ['one is already running', null], 'and never takes on the name of someone else\u2019s'); assert.deepEqual(uploads(), []);
  const r = await start('voron-24', 'a.gcode', ''); assert.deepEqual([r.status, r.body.error], [400, 'The file is empty.']);
});

test('only the known printers', async () => {
  const n = ran.length;
  for (const p of ['', 'voron', 'voron-242', '../voron-24', 'voron-24/../ten-color', 'voron-24;calc', '--help', '__proto__']) assert.equal((await start(p, 'a.gcode')).status, 400, p);
  assert.equal((await ask('GET', '/older?printer=voron-24&name=../../secret')).status, 404);
  assert.equal(ran.length, n);
});

test('the file\u2019s name is never used as it comes', () => {
  const sha = 'abcdef0123456789';
  for (const [said, name] of [
    ['part.gcode', 'part.gcode'], ['Benchy 0.2mm (ABS)_v2+.gco', 'Benchy 0.2mm (ABS)_v2+.gcode'], ['C:\\Users\\x\\part.gcode', 'part.gcode'], ['../../up.gcode', 'up.gcode'],
    ['', 'print-abcdef01.gcode'], ['..', 'print-abcdef01.gcode'], ['CON.gcode', 'print-abcdef01.gcode'], ['nul', 'print-abcdef01.gcode'], ['--commit=x.gcode', 'commit_x-abcdef01.gcode'],
    ['a:b.gcode', 'a_b-abcdef01.gcode'], ['a&calc|"x".gcode', 'a_calc_x_-abcdef01.gcode'], ['pi\u00e8ce.gcode', 'pi_ce-abcdef01.gcode'], ['a\nb\0.gcode', 'a_b_-abcdef01.gcode'], ['.hidden.gcode', 'hidden-abcdef01.gcode'], ['dots...gcode', 'dots-abcdef01.gcode'],
  ]) assert.equal(safeName(said, sha), name, JSON.stringify(said));
  const long = safeName(`${'x'.repeat(500)}.gcode`, sha); assert.equal(long, `${'x'.repeat(80)}-abcdef01.gcode`);
  assert.equal(dirname(safeName('a/b/c.gcode', sha)), '.');
});

test('a full disk has two names', () => {
  for (const code of ['ENOSPC', 'Unknown system error -122']) assert.ok(noRoom(Object.assign(new Error(code), { code })), code);
  for (const e of [new Error('The file is empty.'), Object.assign(new Error(), { code: 'EACCES' }), null]) assert.ok(!noRoom(e));
});

test('only a page of this server, on this PC', async () => {
  const n = ran.length, mine = `127.0.0.1:${port}`;
  for (const headers of [{ origin: 'http://evil.example' }, { origin: 'null' }, { origin: 'http://127.0.0.1:1' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { host: 'evil.example', origin: 'http://evil.example' }, { host: `evil.example:${port}`, origin: `http://evil.example:${port}` }] as Record<string, string>[]) {
    assert.equal((await start('voron-24', 'a.gcode', 'G28', headers)).status, 403, JSON.stringify(headers));
    assert.equal((await ask('POST', '/cancel', '', headers)).status, 403);
  }
  assert.equal((await ask('GET', '/job', '', { 'sec-fetch-site': 'cross-site' })).status, 403);
  const from = (remoteAddress: string, more: object = {}, method = 'POST') => fromThisPage({ method, headers: { host: mine, origin: `http://${mine}`, ...more }, socket: { remoteAddress } });
  assert.deepEqual([from('127.0.0.1'), from('::1'), from('::ffff:127.0.0.1'), from('192.168.1.20'), from('100.64.0.3'), from('127.0.0.1', { origin: undefined }), from('127.0.0.1', { origin: undefined }, 'GET')], [true, true, true, false, false, false, true]);
  assert.equal(ran.length, n);
});

test('a printer\u2019s description has one number, the same as in Python', async () => {
  const folder = join(local, 'printers', 'voron-24'); mkdirSync(join(folder, 'config'), { recursive: true });   // tests/test_quicklook.py has the same files
  for (const [name, text] of Object.entries({ 'build.toml': 'a = 1\r\nb = 2\n', 'config/printer.cfg': '[mcu]\n', 'config/B.cfg': '', 'host.toml': 'left out' })) writeFileSync(join(folder, name), text);
  const now = '5d52161789ae0fa7dcc165747d21f9837e029fae25707d8730d1da2ae7195d7f'; assert.equal(machineSha256(folder), now);
  const elsewhere = join(local, 'elsewhere'); cpSync(join(folder, 'config'), elsewhere, { recursive: true });
  assert.equal(machineSha256(folder, elsewhere), now, 'wherever its config is');
  const results = [['same', now], ['other', 'f'.repeat(64)]].map(([name, machine_sha256]) => ({ name, made: { machine_sha256 } }));
  mkdirSync(join(local, 'quicklook/voron-24'), { recursive: true }); writeFileSync(join(local, 'quicklook/voron-24/index.json'), JSON.stringify({ results }));
  assert.deepEqual((await ask('GET', '/older?printer=voron-24&name=same')).body, []);
  assert.deepEqual((await ask('GET', '/older?printer=voron-24&name=other')).body, ['Made with an older config or description of the simulated printer.']);
});

test('on the server, whoever may reach it may use it', async () => {
  const open = quickLook({ root: local, local, printers: ['voron-24'], allowed: () => true }), s = createServer((req, res) => { void open.handle(req, res); });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/job`, { headers: { origin: 'https://workshop.example.com' } }); s.close();
  assert.deepEqual([r.status, await r.json()], [200, null]);
});
