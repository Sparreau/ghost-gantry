// node --test tools/compare.test.mts     comparing a print with its model, in real Chrome on the real card.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { box, stl, triangles } from '../../src/compare/fixtures.ts';
import { gpuLock, open, type Session } from './browser.mts';

let s: Session;
let unlock: () => void;
const run = <T, A extends unknown[]>(f: (...a: A) => T | Promise<T>, ...a: A) => s.page.evaluate(f as any, ...(a as any)) as Promise<T>;
const near = (a: number, b: number, by: number, what: string) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`);

before(async () => {
  unlock = await gpuLock('compare test');
  s = await open({ web: true, width: 1280, height: 720 });
  await s.page.goto(`${s.url}src/compare/demo/index.html?print=shifted`, { waitUntil: 'load' });
  await s.page.waitForFunction('window.demo', { timeout: 60_000 });
  await run(async () => {
    const w = window as any;
    /** Average color around a point of the print, where the picture shows it. */
    w.colorAt = (png: string, p: number[]) => (async () => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      c.drawImage(bitmap, 0, 0);
      const { beads, camera } = w.demo;
      const v = camera.position.clone().set(...p).applyMatrix4(beads.object.matrixWorld).project(camera);
      return Array.from(c.getImageData(Math.round((v.x / 2 + 0.5) * innerWidth), Math.round((0.5 - v.y / 2) * innerHeight), 1, 1).data.subarray(0, 3));
    })();
  });
});
after(async () => {
  await s?.close();
  unlock?.();
});
const colorAt = async (p: number[]) => run((png, p) => (window as any).colorAt(png, p) as number[], await s.page.screenshot({ encoding: 'base64' }) as string, p);

test('opening a model colors the shifted layer and says so', async () => {
  const st = await run(() => (window as any).demo.ready());
  assert.equal(st.status, 'ready');
  assert.match(st.line, /^99\.5% of the outer wall is within 0\.1 mm · largest miss 0\.50 mm .* layer 50 shifted 0\.50 mm to the right\.$/);
  await run(async () => { const d = (window as any).demo; d.lookFrom([203, 141, 19], [185, 167, 9.8]); await d.still(); });
  const off = await colorAt([185.4, 175, 9.95]), good = await colorAt([185, 175, 8.1]);
  assert.ok(off[0] > off[2] + 60, `too much is orange: ${off}`);
  assert.ok(Math.max(...good) - Math.min(...good) < 30 && good[1] > off[1] + 30, `right is pale: ${good}`);
});

test('the shell lies on the print, and only what sticks out shows in front', async () => {
  const r = await run(async () => {
    const d = (window as any).demo;
    d.compare.view = 'shell';
    await d.still();
    return { mode: d.beads.colorMode, visible: d.compare.shell.object.visible, at: [...d.compare.shell.object.matrix.elements].slice(12, 15) };
  });
  assert.equal(r.mode, 'tool');
  assert.equal(r.visible, true);
  near(r.at[0], 165, 0.01, 'x');
  near(r.at[1], 165, 0.01, 'y');
  near(r.at[2], 0, 1e-4, 'z');
  const out = await colorAt([185.45, 175, 9.95]), under = await colorAt([185, 175, 8.1]);
  assert.ok(under[2] > under[0] + 20, `under the shell it's blue: ${under}`);
  assert.ok(Math.abs(out[2] - out[0]) < 12, `sticking out it isn't: ${out}`);
});

test('moving, tipping and starting over, through the panel', async () => {
  const r = await run(async () => {
    const d = (window as any).demo, wait = async (f: () => boolean) => { while (!f() || d.compare.state.status !== 'ready') await new Promise((r) => setTimeout(r, 20)); };
    d.compare.view = 'distance';
    const input = [...document.querySelectorAll<HTMLInputElement>('.compare .move input')][0];
    input.value = '0.3';
    input.dispatchEvent(new Event('input'));
    await wait(() => d.compare.state.placed.nudge.x === 0.3);
    const moved = { ...d.compare.state, shell: d.compare.shell.object.matrix.elements[12] };
    // Dragging: many wishes, only the last one counts.
    for (let i = 0; i < 50; i++) d.compare.nudge({ x: 0.3 + i * 0.01, y: 1 });
    d.compare.nudge({ x: 0, y: 0 });
    await wait(() => d.compare.state.placed.nudge.x === 0 && d.compare.state.placed.nudge.y === 0);
    const back = d.compare.state;
    d.compare.tip('x');
    await wait(() => d.compare.state.placed.how === 'hand');
    const tipped = d.compare.state;
    ([...document.querySelectorAll('.compare button')].find((b) => b.textContent === 'Start over') as HTMLButtonElement).click();
    await wait(() => d.compare.state.placed.how === 'beads');
    return { moved, back, tipped, over: d.compare.state };
  });
  near(r.moved.shell, 165.3, 0.01, 'shell');
  assert.equal(r.moved.placed.how, 'hand');
  near(r.moved.report.wall, 0.5, 0.02, 'share while 0.3 mm off');
  near(r.back.report.wall, 0.995, 0.001, 'share after moving back');
  near(r.tipped.report.wall, 0.995, 0.001, 'a cube is a cube on any side');
  near(r.over.report.wall, 0.995, 0.001, 'share after starting over');
});

test('a file picked in the panel, and one that is no model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gg-compare-'));
  try {
    writeFileSync(join(dir, 'Another cube.stl'), new Uint8Array(stl(triangles(box(20, 20, 20)))));
    writeFileSync(join(dir, 'broken.stl'), 'solid nothing\nendsolid');
    const pick = (await s.page.$('.compare input[type=file]'))!;
    const settle = (file: string) => run(async (file) => {
      const c = (window as any).demo.compare;
      while (c.state.file !== file || !['ready', 'failed'].includes(c.state.status)) await new Promise((r) => setTimeout(r, 20));
      return { ...c.state, shown: document.querySelector('.compare .result')!.textContent, mode: (window as any).demo.beads.colorMode };
    }, file);
    await (pick as any).uploadFile(join(dir, 'Another cube.stl'));
    const good = await settle('Another cube.stl');
    assert.equal(good.status, 'ready');
    near(good.report.wall, 0.995, 0.001, 'share');
    assert.equal(good.shown, good.line);
    await (pick as any).uploadFile(join(dir, 'broken.stl'));
    const bad = await settle('broken.stl');
    assert.equal(bad.status, 'failed');
    assert.match(bad.shown, /damaged or cut short/);
    assert.equal(bad.mode, 'tool');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a print as it grows, a cleared bed, and closing', async () => {
  const r = await run(async () => {
    const d = (window as any).demo, { beads, compare } = d, wait = async (f: () => boolean) => { const t = performance.now(); while (!f()) { if (performance.now() - t > 15_000) throw new Error(JSON.stringify(compare.state)); await new Promise((r) => setTimeout(r, 20)); } };
    await d.show('good');
    await d.ready();
    const all = new Float32Array(await beads.read(0, beads.count)), n = beads.count;
    beads.clear();
    await wait(() => compare.state.status === 'waiting');
    const waiting = { line: compare.state.line, mode: beads.colorMode };
    const seen: [number, number][] = [];
    for (const part of [0.2, 0.5, 1]) {
      beads.append(all.subarray(beads.count * 8, Math.floor(n * part) * 8));
      const long = compare.state.report?.length ?? 0;
      await wait(() => compare.state.status === 'ready' && compare.state.report.length > long && (part < 1 || compare.state.report.length > 7800));
      seen.push([compare.state.report.wall, compare.state.report.shifts.length]);
    }
    beads.colorBy('kind');
    compare.view = 'off';
    const kept = beads.colorMode;
    compare.close();
    return { waiting, seen, kept, after: compare.state.status, visible: compare.shell.object.visible, marks: beads.core.store.marks.size };
  });
  assert.equal(r.waiting.mode, 'tool');
  assert.deepEqual(r.seen, [[1, 0], [1, 0], [1, 0]]);
  assert.equal(r.kept, 'kind');
  assert.deepEqual([r.after, r.visible, r.marks], ['empty', false, 4]);
});

test('1.5 million beads: quick, and the page keeps drawing', async () => {
  const r = await run(async () => {
    const d = (window as any).demo;
    d.compare.view = 'distance';
    await d.show('gear');
    await d.ready();
    const file = new Blob([d.stl(d.triangles(d.samples.gear.shape))]);
    d.compare.close();
    let last = performance.now(), gap = 0, on = true;
    const watch = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; if (on) requestAnimationFrame(watch); };
    requestAnimationFrame(watch);
    const t = performance.now();
    await d.compare.open(file, 'gear.stl');
    while (d.compare.state.status !== 'ready') await new Promise((r) => setTimeout(r, 5));
    const ms = performance.now() - t;
    const u = performance.now();
    d.compare.nudge({ x: 0.05 });
    while (d.compare.state.placed.nudge.x !== 0.05 || d.compare.state.status !== 'ready') await new Promise((r) => setTimeout(r, 5));
    on = false;
    return { ms, nudge: performance.now() - u, gap, beads: d.beads.count, line: d.compare.state.line };
  });
  console.log(`  ${r.beads} beads: colored ${Math.round(r.ms)} ms after opening the model, ${Math.round(r.nudge)} ms after a nudge; longest pause in drawing ${Math.round(r.gap)} ms`);
  assert.ok(r.beads > 1_500_000);
  assert.ok(r.ms < 8000, `${r.ms}`);
  assert.ok(r.gap < 150, `${r.gap}`);
});

test('no WebGPU errors', async () => {
  assert.deepEqual(await run(() => (window as any).demo.errors), []);
});
