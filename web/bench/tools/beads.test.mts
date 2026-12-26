// node --test tools/beads.test.mts     the module's promises, checked in real Chrome on the real card.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { gpuLock, open, ready, type Session } from './browser.mts';

// Colors a simulated filament changer gave out going from white (1) to black (0). Numbers come in
// the order the colors came up, not by shade.
const TOOLS = { 0: '#161618', 1: '#f4f4f0' };
const MIXES = {
  16: '#404040', 17: '#444444', 18: '#474747', 19: '#4b4b4b', 20: '#4f4f4f', 21: '#535353', 22: '#585858',
  23: '#5c5c5c', 24: '#606060', 25: '#656565', 26: '#6a6a69', 27: '#6e6e6e', 28: '#737373', 29: '#797978',
  30: '#7e7e7e', 31: '#3c3c3c',
};

let s: Session;
let unlock: () => void;
before(async () => {
  unlock = await gpuLock('beads test');
  s = await open({ width: 1280, height: 720 });
  await ready(s.page, `${s.url}?bare=1&w=1280&h=720&capacity=1000`);
  // A block of straight beads: 40 side by side, 25 layers, alternating direction and tool.
  await s.page.evaluate(() => {
    const w = window as any;
    w.block = (n = 1000) => {
      const f = new Float32Array(n * 8);
      const u16 = new Uint16Array(f.buffer);
      const u8 = new Uint8Array(f.buffer);
      for (let i = 0; i < n; i++) {
        const layer = Math.floor(i / 40);
        const k = 100 + (i % 40) * 0.5 + 0.25;
        const z = (layer + 1) * 0.2;
        f.set(layer % 2 ? [k, 100, z, k, 120, z] : [100, k, z, 120, k, z], i * 8);
        u16.set([500, 200, 2450], i * 16 + 12);
        u8[i * 32 + 30] = layer % 3;
        u8[i * 32 + 31] = 3;
      }
      return f;
    };
    w.look = async () => {
      const b = window.bench;
      b.setPose(b.fullPose(0.5, 1.0));
      for (let i = 0; i < 3; i++) { b.draw(); await b.settled(); }
    };
    /** Beads from [x0, y0, z0, x1, y1, z1, width, height, tool, kind], mm. */
    w.make = (list: number[][]) => {
      const f = new Float32Array(list.length * 8);
      const u16 = new Uint16Array(f.buffer);
      const u8 = new Uint8Array(f.buffer);
      list.forEach((b, i) => {
        f.set(b.slice(0, 6), i * 8);
        u16.set([b[6] * 1000, b[7] * 1000, 2500], i * 16 + 12);
        u8.set([b[8], b[9]], i * 32 + 30);
      });
      return f;
    };
    w.show = async (list: number[][], eye: number[], at: number[]) => {
      const { beads, draw, settled, lookFrom } = window.bench;
      beads.clear();
      beads.append(w.make(list), 0);
      lookFrom(eye, at);
      for (let i = 0; i < 30; i++) { draw(); await settled(); }
    };
    /** Which bead is drawn at the middle of bead i. */
    w.at = async (i: number) => {
      const r = w.block(i + 1).subarray(i * 8);
      const mid = [(r[0] + r[3]) / 2, (r[1] + r[4]) / 2, r[2]];
      return (await window.bench.beads.pick(...window.bench.pixelOf(mid)))?.index ?? null;
    };
  });
});
after(async () => {
  await s?.close();
  unlock?.();
});
const run = <T,>(f: () => T | Promise<T>) => s.page.evaluate(f) as Promise<T>;

test('append by index: overlaps dropped, gaps refused, growth keeps everything', async () => {
  const counts = await run(() => {
    const { beads } = window.bench;
    const all = (window as any).block(3000) as Float32Array<ArrayBuffer>;
    const part = (a: number, b: number) => all.subarray(a * 8, b * 8);
    return [
      beads.append(part(0, 300), 0),
      beads.append(part(200, 500), 200),      // 100 of them known
      beads.append(part(100, 400), 100),      // all known
      beads.append(part(600, 700), 600),      // gap
      beads.append(part(500, 613)),           // no index: next
      beads.append(part(613, 1000), 613),
      beads.append(part(1000, 3000), 1000),   // past the capacity: grows
      beads.layers.length,
    ];
  });
  assert.deepEqual(counts, [300, 500, 500, 500, 613, 1000, 3000, 75]);
});

test('pick finds the bead that is drawn, with its record', async () => {
  const r = await run(async () => {
    const w = window as any;
    window.bench.beads.setVisibleCount(1000);
    await w.look();
    const top = [];
    for (const i of [960, 971, 985, 999]) top.push(await w.at(i));
    const h = await window.bench.beads.pick(...window.bench.pixelOf([110, 110.25, 5]));
    return { top, h, sky: await window.bench.beads.pick(2, 2), buried: await w.at(500) };
  });
  assert.deepEqual(r.top, [960, 971, 985, 999]);
  assert.equal(r.sky, null);
  assert.ok(r.buried !== 500 && r.buried !== null);
  const { index, layer, kind, tool, from, to, width, height, temperature } = r.h!;
  assert.deepEqual({ index, layer, kind, tool, width, height, temperature },
    { index: 980, layer: 24, kind: 'solid fill', tool: 0, width: 0.5, height: 0.2, temperature: 245 });
  assert.deepEqual([from, to].flat().map((v) => +v.toFixed(3)), [100, 110.25, 5, 120, 110.25, 5]);
});

test('visible count rewinds and goes forward exactly', async () => {
  const seen = await run(async () => {
    const w = window as any;
    const out: unknown[] = [];
    for (const n of [1000, 990, 500, 41, 40, 1, 0, 40, 500, 990, 1000]) {
      window.bench.beads.setVisibleCount(n);
      await w.look();
      const last = n ? await w.at(n - 1) : null;
      const next = await w.at(n);
      out.push([n, last, next !== n]);
    }
    return out;
  });
  assert.deepEqual(seen, [1000, 990, 500, 41, 40, 1, 0, 40, 500, 990, 1000].map((n) => [n, n ? n - 1 : null, true]));
});

test('visible layers, alone and with a count', async () => {
  const r = await run(async () => {
    const w = window as any;
    const { beads } = window.bench;
    beads.setVisibleCount();
    beads.setVisibleLayers(3, 9);
    await w.look();
    const a = [beads.core.first, beads.core.end, await w.at(399), await w.at(400) === 400];
    beads.setVisibleCount(380);
    await w.look();
    const b = [beads.core.first, beads.core.end, await w.at(379)];
    beads.setVisibleCount(50);             // before the first visible layer
    await w.look();
    const c = [beads.core.end - beads.core.first, await w.at(49)];
    beads.setVisibleLayers();
    beads.setVisibleCount();
    await w.look();
    return { a, b, c, all: [beads.core.first, beads.core.end] };
  });
  assert.deepEqual(r, { a: [120, 400, 399, false], b: [120, 380, 379], c: [0, null], all: [0, 3000] });
});

test('clear starts a new plate, and strings add no layers', async () => {
  const r = await run(async () => {
    const w = window as any;
    const { beads } = window.bench;
    beads.setVisibleCount(10);
    beads.clear();
    await w.look().catch(() => {});
    const empty = [beads.count, beads.layers.length, await beads.pick(640, 360)];
    const late = beads.append(w.block(20), 5);       // from the old plate: a gap here
    const block = w.block(80) as Float32Array;
    new Uint8Array(block.buffer)[41 * 32 + 31] = 9;
    block[41 * 8 + 2] = 3;                           // a string that starts high up
    const now = beads.append(block as any, 0);
    await w.look();
    return { empty, late, now, layers: beads.layers.length, last: await w.at(79) };
  });
  assert.deepEqual(r, { empty: [0, 0, null], late: 0, now: 80, layers: 2, last: 79 });
});

/** Brightness, 0 to 255, along a line of the picture between two points of the print. */
async function shades(from: number[], to: number[], n: number): Promise<number[]> {
  const png = await s.page.screenshot({ encoding: 'base64' });
  return s.page.evaluate(async (png, from, to, n) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    c.drawImage(bitmap, 0, 0);
    const d = c.getImageData(0, 0, bitmap.width, bitmap.height).data;
    return Array.from({ length: n }, (_, i) => {
      const [x, y] = window.bench.pixelOf(from.map((v, a) => v + ((to[a] - v) * i) / (n - 1)));
      const o = (Math.round(y) * bitmap.width + Math.round(x)) * 4;
      return (d[o] + d[o + 1] + d[o + 2]) / 3;
    });
  }, png, from, to, n);
}

test('a color change is smooth from tool to mixes to tool', async () => {
  // White, sixteen mixes, black: 2 mm beads in one line, 0.45 mm wide.
  const order = [1, 1, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 31, 0, 0];
  await s.page.evaluate(async (order, colors) => {
    for (const [n, c] of Object.entries(colors)) window.bench.beads.setToolColor(+n, c, 0);
    Object.assign(window.bench.beads.core.look, { grain: 0, unevenness: 0 });
    const line = order.map((tool, i) => [100 + i * 2, 100, 0.2, 102 + i * 2, 100, 0.2, 0.45, 0.2, tool, 1]);
    await (window as any).show(line, [120, 99.9, 75], [120, 100, 0.2]);
  }, order, { ...TOOLS, ...MIXES });
  const v = await shades([104, 100, 0.2], [137, 100, 0.2], 331);           // ten samples a millimeter
  // White to the first mix is a big step, by the changer's own colors. After it, only small ones.
  const mixes = v.slice(20);
  const jumps = mixes.slice(1).map((x, i) => Math.abs(x - mixes[i]));
  assert.ok(mixes[0] - mixes.at(-1)! > 40, `from ${mixes[0]} to ${mixes.at(-1)}`);
  assert.ok(Math.max(...jumps) < 4, `largest jump ${Math.max(...jumps)}`);
  // No dark lines where beads meet: it never dips below what comes later.
  assert.ok(mixes.every((x, i) => x > Math.max(...mixes.slice(i)) - 5));
  // Two real tools side by side keep their own colors.
  const apart = await run(async () => {
    await (window as any).show([[100, 100, 0.2, 105, 100, 0.2, 0.45, 0.2, 1, 1], [105, 100, 0.2, 110, 100, 0.2, 0.45, 0.2, 0, 1]],
      [105, 99.9, 20], [105, 100, 0.2]);
  });
  void apart;
  const two = await shades([102.6, 100, 0.2], [104.6, 100, 0.2], 21);
  assert.ok(Math.max(...two) - Math.min(...two) < 12, `white bleeds: ${Math.min(...two)} to ${Math.max(...two)}`);
});

test('beads with no length are round dots, and columns of them hold up', async () => {
  const r = await run(async () => {
    const w = window as any;
    const line = [100, 100, 0.2, 104, 100, 0.2, 0.5, 0.2, 0, 0];
    const dot = [106, 100, 0.2, 106, 100, 0.2, 1, 0.2, 0, 0];
    const inLine = [[108, 100, 0.2, 110, 100, 0.2, 0.5, 0.2, 0, 0], [110, 100, 0.2, 110, 100, 0.2, 0.5, 0.2, 0, 0], [110, 100, 0.2, 112, 100, 0.2, 0.5, 0.2, 0, 0]];
    const column = Array.from({ length: 40 }, (_, i) => [115, 100, 3 - i * 0.03, 115, 100, 2.97 - i * 0.03, i ? 1 : 0, i % 7 ? 0.2 : 0, 0, 0]);
    await w.show([line, dot, ...inLine, ...column], [108, 98, 30], [108, 100, 0.2]);
    const at = async (x: number, y: number, z = 0.2) => (await window.bench.beads.pick(...window.bench.pixelOf([x, y, z])))?.index ?? null;
    const around = [];
    for (const [dx, dy] of [[0, 0], [0.4, 0], [-0.4, 0], [0, 0.4], [0, -0.4], [0.3, 0.3], [0.7, 0], [0, 0.7], [0.45, 0.45]]) around.push(await at(106 + dx, 100 + dy));
    const passed = [await at(109, 100), await at(111, 100)];
    const top = await at(115, 100, 3);
    // Up close too, where beads are detailed tubes.
    window.bench.lookFrom([106, 98.5, 3], [106, 100, 0.2]);
    for (let i = 0; i < 4; i++) { window.bench.draw(); await window.bench.settled(); }
    const near = [];
    for (const [dx, dy] of [[0, 0], [0.45, 0], [0, 0.45], [0.55, 0], [0, 0.55]]) near.push(await at(106 + dx, 100 + dy));
    return { around, passed, top, near, layers: window.bench.beads.layers.length };
  });
  assert.deepEqual(r.around, [1, 1, 1, 1, 1, 1, null, null, null]);
  assert.deepEqual(r.near, [1, 1, 1, null, null]);
  assert.deepEqual(r.passed, [2, 4]);
  assert.ok(r.top! >= 5, String(r.top));
  assert.equal(r.layers, 1);
  // Nothing went black or white hot.
  const v = await shades([105.7, 100, 0.2], [106.3, 100, 0.2], 13);
  assert.ok(Math.min(...v) > 12 && Math.max(...v) < 120, v.map(Math.round).join(' '));
});

test('every kind has a name, "unknown" and kinds that don\'t exist too', async () => {
  const r = await run(async () => {
    const w = window as any;
    window.bench.beads.colorBy('kind');
    await w.show([0, 1, 77, 255, 10, 11].map((kind, i) => [100, 100 + i, 0.2, 104, 100 + i, 0.2, 0.8, 0.2, 0, kind]), [102, 99, 18], [102, 102.5, 0.2]);
    const names = [];
    for (let i = 0; i < 6; i++) names.push((await window.bench.beads.pick(...window.bench.pixelOf([102, 100 + i, 0.2])))?.kind);
    return { names, layers: window.bench.beads.layers.length };
  });
  assert.deepEqual(r, { names: ['unknown', 'outer wall', 'unknown', 'unknown', 'top surface', 'overhang wall'], layers: 1 });
  for (const y of [100, 102, 103]) assert.ok((await shades([102, y, 0.2], [102.5, y, 0.2], 3))[0] > 60);
  await run(() => window.bench.beads.colorBy('tool'));
});

test('beads shade the bed when the very first draw is multisampled', async () => {
  const page = await s.browser.newPage();
  try {
    await page.setViewport({ width: 800, height: 450 });
    await ready(page, `${s.url}?bare=1&w=800&h=450&capacity=1000&post=none&msaa=1`);
    const v = await page.evaluate(async () => {
      const { beads, draw, settled, lookFrom, errors, renderer } = window.bench;
      // A wall 6 mm high. The light comes from the left and front, so its shadow falls right and back.
      const n = 30 * 8;
      const f = new Float32Array(n * 8);
      const u16 = new Uint16Array(f.buffer);
      for (let i = 0; i < n; i++) {
        const y = 100 + (i % 8) * 0.45;
        const z = 0.2 * (Math.floor(i / 8) + 1);
        f.set([100, y, z, 120, y, z], i * 8);
        u16.set([450, 200, 2500], i * 16 + 12);
      }
      beads.append(f, 0);
      lookFrom([112, 150, 45], [112, 105, 0]);   // from behind, or the wall hides its shadow
      for (let i = 0; i < 3; i++) { draw(); await settled(); }
      return { errors: errors.slice(0, 1).map((e) => e.slice(0, 200)), samples: (renderer as any).samples };
    });
    assert.deepEqual(v, { errors: [], samples: 4 });
    const png = await page.screenshot({ encoding: 'base64' });
    const [shade, open] = await page.evaluate(async (png) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      c.drawImage(bitmap, 0, 0);
      return [[112, 105.5, 0], [90, 105.5, 0]].map((p) => {
        const [x, y] = window.bench.pixelOf(p);
        const d = c.getImageData(Math.round(x) - 4, Math.round(y) - 4, 9, 9).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
        return sum / 243;
      });
    }, png);
    assert.ok(open > 15 && shade < open * 0.75, `in the shadow ${shade}, beside it ${open}`);
  } finally {
    await page.close();
  }
});

test('temperature runs along the strand, and its range fits the print', async () => {
  const r = await run(async () => {
    const w = window as any;
    const { beads } = window.bench;
    beads.setToolColor(0, '#808080', 0.5);
    beads.colorBy('temperature');
    const none = beads.temperatureRange;
    // One line that heats up from 240 to 262 degrees, 2 mm at a time, with a cold blob beside it.
    const f = w.make([...Array.from({ length: 12 }, (_, i) => [100 + i * 2, 100, 0.2, 102 + i * 2, 100, 0.2, 0.45, 0.2, 0, 1]), [110, 104, 3, 110, 104, 3, 1, 1, 0, 8]]);
    const u16 = new Uint16Array(f.buffer);
    for (let i = 0; i < 12; i++) u16[i * 16 + 14] = 2400 + i * 20;
    u16[12 * 16 + 14] = 900;
    beads.clear();
    beads.append(f, 0);
    window.bench.lookFrom([112, 99.9, 45], [112, 100, 0.2]);
    for (let i = 0; i < 30; i++) { window.bench.draw(); await window.bench.settled(); }
    const fits = beads.temperatureRange;
    beads.colorBy('temperature', [200, 300]);
    const given = beads.temperatureRange;
    beads.colorBy('temperature');
    return { none, fits, given };
  });
  assert.deepEqual(r.fits, [240, 265]);
  assert.deepEqual(r.given, [200, 300]);
  const v = await shades([101, 100, 0.2], [123, 100, 0.2], 441);        // twenty samples a millimeter
  const jumps = v.slice(1).map((x, i) => Math.abs(x - v[i]));
  assert.ok(Math.max(...jumps) < 5, `largest jump ${Math.max(...jumps)}`);
  assert.ok(Math.max(...v) - Math.min(...v) > 30);
  await run(() => window.bench.beads.colorBy('tool'));
});

test('beads read back as they came, and misses show in blue, pale and orange', async () => {
  const r = await run(async () => {
    const w = window as any;
    const { beads, draw, settled } = window.bench;
    const plate = beads.plate;
    await w.show(Array.from({ length: 6 }, (_, i) => [100 + i * 4, 100, 0.2, 104 + i * 4, 100, 0.2, 0.45, 0.2, 0, 1]), [112, 99.9, 45], [112, 100, 0.2]);
    const f = w.make(Array.from({ length: 6 }, (_, i) => [100 + i * 4, 100, 0.2, 104 + i * 4, 100, 0.2, 0.45, 0.2, 0, 1]));
    const back = new Float32Array(await beads.read(2, 99));
    const same = back.length === 32 && back.every((x, i) => Object.is(x, f[16 + i]));
    // Too little, right, too much, from right to too much, not compared, and one past the marks.
    beads.setMarks(Int16Array.of(-500, -500, 40, 40), 0);
    beads.setMarks(Int16Array.of(500, 500, 0, 500, -32768, -32768), 2);
    beads.colorBy('miss');
    for (let i = 0; i < 30; i++) { draw(); await settled(); }
    return { same, plates: beads.plate - plate, past: (await beads.read(6, 5)).byteLength };
  });
  assert.deepEqual(r, { same: true, plates: 1, past: 0 });
  const png = await s.page.screenshot({ encoding: 'base64' });
  const rgb = await s.page.evaluate(async (png) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    c.drawImage(bitmap, 0, 0);
    return [102, 106, 110, 112.4, 115.6, 118, 122].map((x) => {
      const [px, py] = window.bench.pixelOf([x, 100, 0.2]);
      return Array.from(c.getImageData(Math.round(px), Math.round(py), 1, 1).data.subarray(0, 3));
    });
  }, png);
  const [little, right, much, starts, ends, none, past] = rgb;
  const gray = (c: number[]) => Math.max(...c) - Math.min(...c);
  assert.ok(little[2] > little[0] + 60, `too little is blue: ${little}`);
  assert.ok(much[0] > much[2] + 60, `too much is orange: ${much}`);
  assert.ok(gray(right) < 25 && right[0] > none[0] + 60, `right is pale: ${right}, ${none}`);
  assert.ok(gray(starts) < 25 && ends[0] > ends[2] + 40, `runs along the bead: ${starts} to ${ends}`);
  assert.ok(gray(none) < 25 && none.every((x, i) => Math.abs(x - past[i]) < 6), `not compared: ${none}, ${past}`);
  const after = await run(() => {
    window.bench.beads.clear();
    window.bench.beads.colorBy('tool');
    return window.bench.beads.core.store.marks.size;
  });
  assert.equal(after, 4);
});

test('where beads overlap, one is on top all over', async () => {
  // Two crossing beads of the same height, black over white: the later one must win everywhere.
  await run(async () => {
    const { beads } = window.bench;
    beads.setToolColor(0, '#161618', 0);
    beads.setToolColor(1, '#f4f4f0', 0);
    await (window as any).show([[100, 100, 0.2, 110, 100, 0.2, 2, 0.2, 1, 1], [105, 95, 0.2, 105, 105, 0.2, 2, 0.2, 0, 1]], [105.3, 97, 14], [105, 100, 0.2]);
  });
  for (const y of [99.4, 99.8, 100, 100.2, 100.6]) {
    const v = await shades([104.4, y, 0.2], [105.6, y, 0.2], 60);
    assert.ok(Math.max(...v) - Math.min(...v) < 25, `at y ${y}: ${Math.min(...v)} to ${Math.max(...v)}`);
  }
});

test('the depth order leaves no marks, and never shows a lower layer', async () => {
  // Up close: a white layer, and on it a black strand of 24 short beads.
  await run(async () => {
    const { beads } = window.bench;
    beads.setToolColor(0, '#404044', 0);
    beads.setToolColor(1, '#f4f4f0', 0);
    const low = Array.from({ length: 24 }, (_, i) => [98 + i * 0.6, 100, 0.2, 98.6 + i * 0.6, 100, 0.2, 0.5, 0.2, 1, 1]);
    const high = low.map(([x0, y0, , x1, y1]) => [x0, y0, 0.25, x1, y1, 0.25, 0.5, 0.2, 0, 1]);
    await (window as any).show([...low, ...high], [105, 99, 9], [105, 100, 0.25]);
  });
  const v = await shades([100, 100, 0.25], [110, 100, 0.25], 1200);
  assert.ok(Math.max(...v) < 150, `white shows through: ${Math.max(...v)}`);
  const jumps = v.slice(1).map((x, i) => Math.abs(x - v[i]));
  assert.ok(Math.max(...jumps) < 6, `largest jump ${Math.max(...jumps)}`);
});

test('going back in saved shadow maps gives exactly the maps drawn from scratch', async () => {
  const wrong = await run(async () => {
    const { beads, draw, settled, renderer, bench } = { ...window.bench, bench: window.bench };
    const core = beads.core;
    const device = (renderer as any).backend.device as GPUDevice;
    const hash = async (texture: GPUTexture) => {
      const row = texture.width * 2;
      const b = device.createBuffer({ size: row * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const e = device.createCommandEncoder();
      e.copyTextureToBuffer({ texture }, { buffer: b, bytesPerRow: row }, [texture.width, texture.height]);
      device.queue.submit([e.finish()]);
      await b.mapAsync(GPUMapMode.READ);
      const u = new Uint32Array(b.getMappedRange());
      let h = 0;
      let used = 0;
      for (let i = 0; i < u.length; i++) {
        if (u[i]) used++;
        h = (Math.imul(h, 31) + u[i]) | 0;
      }
      b.destroy();
      return `${h}/${used}`;
    };
    const step = core.mapStep;
    const all = (window as any).block(24_000);
    beads.clear();
    beads.append(all, 0);
    bench.setPose(bench.fullPose(0.5, 1.0));
    const at = async (n: number, low: number) => {
      beads.setVisibleCount(n);
      beads.setVisibleLayers(low);
      let frames = 0;
      do { draw(); await settled(); } while (core.catchingUp && ++frames < 200);
      return { frames, maps: [await hash(core.shadow.texture), await hash(core.sky.texture)].join(' '), saved: core.shadow.saved.length };
    };
    const places: [number, number][] = [[24_000, 0], [23_900, 0], [20_000, 0], [23_000, 0], [5_000, 0], [4_999, 0], [100, 0],
      [0, 0], [17_321, 0], [24_000, 0], [24_000, 200], [12_345, 200], [24_000, 7], [9_000, 0]];
    const got = [];
    core.mapStep = 1024;                       // small, so 24,000 beads need many copies
    core.refreshMaps();
    for (const [n, low] of places) got.push(await at(n, low));
    const most = Math.max(...got.map((g) => g.saved));
    core.mapStep = step;                       // so large that every place is drawn from the start
    const out: unknown[] = [];
    for (let i = 0; i < places.length; i++) {
      core.refreshMaps();
      const want = await at(...places[i]);
      if (want.maps !== got[i].maps) out.push([places[i], got[i], want]);
    }
    return { out, most, frames: Math.max(...got.map((g) => g.frames)), empty: got[7].maps, full: got[0].maps };
  });
  assert.deepEqual(wrong.out, []);
  assert.ok(wrong.most > 4 && wrong.most <= 8, `${wrong.most} copies`);
  assert.ok(wrong.frames > 2 && wrong.frames < 60, `${wrong.frames} frames to catch up`);
  assert.equal(wrong.empty, '0/0 0/0');
  assert.ok(!/\/0/.test(wrong.full), wrong.full);
});

test('a print that came loose is drawn, shaded and picked where it is now', async () => {
  // A purge line that stays, and a block turned about its middle and pushed aside. The other picture
  // has the same beads laid there in the first place.
  const shoot = async (loose: boolean) => {
    const facts = await run(new Function(`return (async () => {
      const w = window, { beads, draw, settled, lookFrom, pixelOf } = w.bench;
      const turn = 0.4, c = Math.cos(turn), s = Math.sin(turn);
      const x = 110 - (c * 110 - s * 110) + 6, y = 110 - (s * 110 + c * 110) - 5;
      const there = (p) => [c * p[0] - s * p[1] + x, s * p[0] + c * p[1] + y, p[2]];
      const line = w.make(Array.from({ length: 20 }, (_, i) => [90 + i * 2, 90, 0.2, 92 + i * 2, 90, 0.2, 0.5, 0.2, 0, 8]));
      const block = w.block();
      beads.core.look.grain = beads.core.look.unevenness = 0;
      if (!${loose}) for (let i = 0; i < 1000; i++) { block.set(there(block.subarray(i * 8)), i * 8); block.set(there(block.subarray(i * 8 + 3)), i * 8 + 3); }
      beads.clear();
      beads.append(line, 0);
      beads.append(block, 20);
      if (${loose}) beads.move(20, x, y, turn);
      lookFrom([140, 60, 45], [112, 104, 2]);
      const show = async (n) => { for (let i = 0; i < n; i++) { draw(); await settled(); } };
      await show(40);
      // Bead 1010 of the plate: in the top layer.
      const bead = w.block().subarray(990 * 8), from = there(bead), to = there(bead.subarray(3));
      const mid = from.map((v, a) => (v + to[a]) / 2);
      const hit = await beads.pick(...pixelOf(mid));
      return {
        hit: hit?.index, off: hit && Math.max(...from.map((v, a) => Math.abs(v - hit.from[a])), ...to.map((v, a) => Math.abs(v - hit.to[a]))),
        catchingUp: beads.stats().catchingUp, moved: beads.moved?.from ?? null,
      };
    })()`) as () => Promise<{ hit: number; off: number; catchingUp: boolean; moved: number | null }>);
    return { facts, png: await s.page.screenshot({ encoding: 'base64' }) };
  };
  const a = await shoot(true);
  const b = await shoot(false);
  for (const { facts } of [a, b]) {
    assert.equal(facts.hit, 1010);
    assert.ok(facts.off < 1e-3, `ends ${facts.off} mm off`);
    assert.equal(facts.catchingUp, false);
  }
  assert.deepEqual([a.facts.moved, b.facts.moved], [20, null]);
  const apart = await s.page.evaluate(async (pngs) => {
    const [p, q] = await Promise.all(pngs.map(async (png) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      c.drawImage(bitmap, 0, 0);
      return c.getImageData(0, 0, bitmap.width, bitmap.height).data;
    }));
    let sum = 0, far = 0, lit = 0;
    for (let i = 0; i < p.length; i += 4) {
      const d = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2]));
      sum += d;
      if (d > 24) far++;
      if (p[i] + p[i + 1] + p[i + 2] > 120) lit++;
    }
    return { mean: (sum * 4) / p.length, far, lit };
  }, [a.png, b.png]);
  assert.ok(apart.lit > 50_000, `${apart.lit} pixels show something`);
  assert.ok(apart.mean < 0.5 && apart.far < 500, `the two pictures differ: ${JSON.stringify(apart)}`);

  // Back to where it was laid, as when replaying an earlier moment.
  const back = await run(async () => {
    const w = window as any;
    const { beads, draw, settled } = window.bench;
    beads.clear();
    beads.append(w.block(), 0);
    beads.move(0, 40, 0, 0);
    await w.look();
    const away = await w.at(990);
    beads.move(null);
    await w.look();
    const here = await w.at(990);
    beads.move(500, 0, 0, 0.001);
    beads.clear();
    draw(); await settled();
    beads.core.look.grain = 0.07;
    beads.core.look.unevenness = 0.05;
    return { away, here, afterClear: beads.moved };
  });
  assert.deepEqual(back, { away: null, here: 990, afterClear: null });
});

test('no WebGPU errors', async () => {
  assert.deepEqual(await run(() => window.bench.errors), []);
});
