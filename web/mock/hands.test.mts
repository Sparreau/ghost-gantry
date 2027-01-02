// The steps of a change by hand, in order, against the mock and a small stand-in for Moonraker. The mock
// refuses what simd refuses, in the same words.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Hands, type Desk, type Note } from '../src/app/hands.ts';
import type { SimPrinter } from '../src/app/printers.ts';
import { LiveClient } from '../src/live/index.ts';
import { MockServer } from './server.mts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, f: () => unknown, ms = 20000) {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(5)) if (f()) return;
  assert.fail(`timed out waiting until ${what}`);
}
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return (s.address() as AddressInfo).port; };

/** Notes and locks as the browser keeps them, for every page of one test. */
function desk(): Desk & { notes: Map<string, string> } {
  const notes = new Map<string, string>(), held = new Map<string, Promise<unknown>>();
  return {
    notes,
    read: (id) => JSON.parse(notes.get(id) ?? 'null') as Note | null,
    write: (id, n) => { if (n) notes.set(id, JSON.stringify(n)); else notes.delete(id); },
    async hold(id, wait, go) {
      if (held.has(id) && !wait) return null;
      while (held.has(id)) await held.get(id);
      const p = go(); held.set(id, p.catch(() => {}));
      try { return await p; } finally { held.delete(id); }
    },
  };
}

/** A mock printer that stands still and hot with filament in it, and everything it's told, in order. */
async function printer(id: string, hot = true, macros = true) {
  const mock = new MockServer({ speed: 40 }), m = mock.machine, said: string[] = [];
  m.stop(); m.state = 'standby';
  if (hot) { m.temps.extruder = m.targets.extruder = 255; m.temps.heater_bed = m.targets.heater_bed = 100; }
  const run = async (line: string) => {
    const s = Number(/S([\d.]+)/.exec(line)?.[1] ?? 0);
    if (/^M10[49]/.test(line)) m.targets.extruder = s;
    if (line.startsWith('M140')) m.targets.heater_bed = s;
    if (line.startsWith('M109')) while (m.temps.extruder < s - 2) await sleep(5);
    // A real heater's last pulse outlasts the command.
    if (line === 'TURN_OFF_HEATERS') setTimeout(() => { m.targets.extruder = m.targets.heater_bed = 0; }, 150);
  };
  let queue = Promise.resolve();
  const moonraker = createServer((req, res) => {
    const answer = (result: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result })); };
    if (req.url === '/printer/objects/list') { answer({ objects: ['extruder', ...(macros ? ['gcode_macro LOAD_FILAMENT', 'gcode_macro UNLOAD_FILAMENT'] : [])] }); return; }
    if (req.url!.startsWith('/printer/objects/query')) { answer({ status: { extruder: { target: m.targets.extruder }, heater_bed: { target: m.targets.heater_bed }, print_stats: { state: m.state } } }); return; }
    let body = ''; req.on('data', (d) => { body += d; });
    req.on('end', () => { const { script } = JSON.parse(body) as { script: string }; said.push(...script.split('\n')); queue = queue.then(async () => { for (const l of script.split('\n')) await run(l); answer('ok'); }); });
  });
  const state = createServer(); mock.attach(state); mock.start();
  const at: SimPrinter = { id, state: `ws://127.0.0.1:${await listen(state)}/state`, mainsail: '', moonraker: `http://127.0.0.1:${await listen(moonraker)}`, structure: '', look: null as never };
  const links: LiveClient[] = [];
  /** Opens the page on it: a link whose commands are written down, and its hands. */
  const open = async (d: Desk) => {
    const link: LiveClient = new LiveClient({ url: at.state, onHello: () => void hands.welcome() }), hands = new Hands(link, at, d, 0.05), send = link.do.bind(link);
    link.do = async (what, args = {}) => {
      const name = [what, args.part ?? args.material].filter(Boolean).join(' ');
      try { const r = await send(what, args); said.push(name); return r; }
      catch (e) { const no = `${name}: ${(e as Error).message.replace(/\d+ °C\. /, '# °C. ')}`; if (said.at(-1) !== no) said.push(no); throw e; }
    };
    links.push(link); link.connect(); await until(`${id} is live`, () => Object.keys(link.loaded).length);
    return { link, hands };
  };
  return { mock, m, said, at, open, close: () => { links.forEach((l) => l.close()); mock.stop(); state.close(); moonraker.closeAllConnections(); moonraker.close(); } };
}

const FIT = (part: string) => [
  `swap_part ${part}: The hotend heater is on. Turn it off and let it cool first.`,
  'M109 S255', 'UNLOAD_FILAMENT', 'M400', 'unload_filament',
  'TURN_OFF_HEATERS', 'M106 S255',
  `swap_part ${part}: The hotend heater is on. Turn it off and let it cool first.`,
  `swap_part ${part}: The nozzle is at # °C. Let it cool below 60 °C first.`,
  `swap_part ${part}: The print sheet is at # °C. Let it cool below 60 °C first.`,
  `swap_part ${part}`,
  'load_filament ABS', 'M109 S255', 'LOAD_FILAMENT', 'M400',
  'M106 S0', 'M104 S255', 'M140 S100',
];

test("a config without filament macros gets plain moves, none over Klipper's own limit of 50 mm", { timeout: 60000 }, async () => {
  const p = await printer('stock', true, false);
  try {
    const { hands, link } = await p.open(desk());
    link.hello!.materials = { ABS: 255 };
    await hands.fit('a4t-g2', () => {});
    assert.equal(hands.refused, null); assert.equal(hands.loaded?.[1].material, 'ABS');
    assert.ok(!p.said.some((l) => /_FILAMENT$/.test(l)));
    const moves = p.said.filter((l) => l.startsWith('G1')).map((l) => Number(/E(-?\d+)/.exec(l)![1]));
    assert.ok(moves[0] === -50 && moves.slice(1).every((e) => e > 0) && moves.every((e) => Math.abs(e) <= 50), moves.join());
    assert.equal(p.said.filter((l) => l.startsWith('SAVE')).length, p.said.filter((l) => l.startsWith('RESTORE')).length);
  } finally { p.close(); }
});

test('parts are fitted to a hot, loaded printer twice in a row, in the right order', { timeout: 60000 }, async () => {
  const p = await printer('a'), d = desk();
  try {
    const { hands, link } = await p.open(d);
    link.hello!.materials = { ABS: 255 };
    p.m.temps.heater_bed = 110;   // so the sheet is the last to cool
    for (const part of ['a4t-g2', 'real']) {
      p.said.length = 0; let fitted = 0;
      await hands.fit(part, () => { fitted++; });
      assert.equal(hands.refused, null); assert.equal(hands.halfway, null); assert.equal(hands.busy, null); assert.equal(fitted, 1);
      const want = FIT(part); if (!p.said.includes(want[9])) want.splice(9, 1);   // the sheet can be cool before the nozzle
      assert.deepEqual(p.said, want);
      await until('the filament is in again', () => hands.loaded?.[1].material === 'ABS');
      assert.deepEqual([p.m.targets.extruder, p.m.targets.heater_bed], [255, 100]); assert.equal(d.notes.size, 0);
    }
  } finally { p.close(); }
});

test('nothing is done while a print runs, or while another window is at it', { timeout: 60000 }, async () => {
  const p = await printer('a'), d = desk();
  try {
    const one = await p.open(d), two = await p.open(d);
    for (const state of ['printing', 'paused'] as const) {
      p.m.state = state;
      for (const go of [() => one.hands.fit('a4t-g2', () => assert.fail('fitted')), () => one.hands.load('PETG', '#2060d0'), () => one.hands.unload(), () => one.hands.clearPlate()]) {
        await go(); assert.match(one.hands.refused!.why, /A print is running/); assert.equal(one.hands.halfway, null);
      }
    }
    assert.equal(p.said.length, 0);
    p.m.state = 'standby';
    const job = one.hands.fit('a4t-g2', () => {}); await until('it waits', () => one.hands.waiting);
    const before = p.said.length; await two.hands.unload(); assert.match(two.hands.refused!.why, /Another window/);
    assert.ok(p.said.slice(before).every((s) => s.startsWith('swap_part')));
    // A print that starts meanwhile is left alone.
    p.m.state = 'printing'; await job;
    assert.match(one.hands.halfway!, /A print is running.*Changing the parts stopped while waiting for .* The ABS is still out\./);
    assert.ok(!p.said.some((s) => /^M104|^M140|^M106 S0/.test(s)));
  } finally { p.close(); }
});

test('switching to another printer stops the job, never touches the other one, and is told on return', { timeout: 60000 }, async () => {
  const a = await printer('a'), b = await printer('b'), d = desk();
  try {
    // At each point, the page leaves for the other printer.
    for (const [where, there] of [['heating', () => a.said.includes('M109 S255')], ['cooling', () => a.said.some((s) => / °C/.test(s))]] as const) {
      a.said.length = 0; a.m.tools[0].loaded = true;
      const { hands, link } = await a.open(d); link.hello!.materials = { ABS: 255 }; if (where === 'heating') a.m.temps.extruder = 150;
      const job = hands.fit('a4t-g2', () => assert.fail('fitted')); await until(where, there);
      hands.leave(); link.close(); const other = await b.open(d);
      await job; const steps = [...a.said];
      assert.ok(!steps.includes('load_filament ABS') && !steps.includes('swap_part a4t-g2'));
      if (where === 'heating') assert.ok(!steps.includes('M140 S100'), 'the bed was never changed');
      else assert.deepEqual(steps.slice(-3), ['M106 S0', 'M104 S255', 'M140 S100']);
      assert.deepEqual(b.said, []); assert.equal(other.hands.busy, null); assert.equal(other.hands.refused, null); assert.equal(other.hands.halfway, null);
      const back = await a.open(d); await until('it says where it stopped', () => back.hands.halfway);
      assert.match(back.hands.halfway!, where === 'heating' ? /switched to another printer\. Changing the parts stopped while heating the nozzle to 255°\.$/ : /stopped while waiting for the \w+( \w+)? to cool\. The ABS is still out\.$/);
      await sleep(100); assert.deepEqual(a.said, steps);   // the heaters were put back once
      back.hands.dismiss(); assert.equal(back.hands.halfway, null); assert.equal(d.notes.size, 0);
    }
  } finally { a.close(); b.close(); }
});

test('a page closed halfway is told by the next one, which puts the heaters back', { timeout: 60000 }, async () => {
  const p = await printer('a', false), d = desk();
  try {
    const first = await p.open(d); p.m.tools = { 0: { ...p.m.tools[0], loaded: false }, 1: { ...p.m.tools[1], loaded: false } }; await until('both are empty', () => !first.hands.loaded);
    const note: Note = { session: first.link.hello!.session, job: 'parts', step: 'heating the nozzle to 255°', why: null, out: { material: 'ABS', color: '#b3202a', tool: '0' }, before: { extruder: 0, heater_bed: 60 }, nozzle: 255, tidy: false };
    first.link.close(); p.m.targets.extruder = 255; d.write('a', note);
    const next = await p.open(d); await until('it is tidy', () => d.read('a')?.tidy);
    assert.equal(next.hands.halfway, 'The page was closed. Changing the parts stopped while heating the nozzle to 255°. The ABS is still out.');
    assert.deepEqual(p.said, ['M106 S0', 'M104 S0', 'M140 S60']);
    // Someone else's temperature stays, and a restarted simulator has nothing halfway.
    p.said.length = 0; p.m.targets.extruder = 200; d.write('a', note); await next.hands.welcome(); assert.deepEqual(p.said, ['M106 S0']); assert.equal(p.m.targets.extruder, 200);
    // A second window changed only the bed while the nozzle was still ours.
    p.said.length = 0; p.m.targets.extruder = 255; p.m.targets.heater_bed = 45;
    d.write('a', note); await next.hands.welcome();
    assert.deepEqual(p.said, ['M106 S0', 'M104 S0']); assert.equal(p.m.targets.heater_bed, 45);
    d.write('a', { ...note, session: 'an earlier run' }); await next.hands.welcome(); assert.equal(next.hands.halfway, null); assert.equal(d.notes.size, 0);
  } finally { p.close(); }
});
