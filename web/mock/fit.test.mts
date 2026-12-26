// The picture's size: from the first moment, at every scaling, and never more pixels than asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fit } from '../src/app/fit.ts';

function desk(innerWidth: number, innerHeight: number, devicePixelRatio: number, limit = Infinity) {
  const resized: (() => void)[] = []; let moved = () => {};
  const screen = { innerWidth, innerHeight, devicePixelRatio, addEventListener: (_: 'resize', f: () => void) => { resized.push(f); }, matchMedia: () => ({ addEventListener: (_: 'change', f: () => void) => { moved = f; } }) };
  const drawn = { ratio: 0, width: 0, height: 0, setPixelRatio(r: number) { this.ratio = r; }, setSize(w: number, h: number) { this.width = w; this.height = h; } };
  const lens = { aspect: 0, updateProjectionMatrix() {} };
  const fit = new Fit(screen, drawn, lens, limit);
  return { fit, lens, drawn, resize(w: number, h: number) { screen.innerWidth = w; screen.innerHeight = h; resized.forEach((f) => f()); }, move(r: number) { screen.devicePixelRatio = r; moved(); }, pixels: () => [Math.round(drawn.width * drawn.ratio), Math.round(drawn.height * drawn.ratio)] };
}

test('a window resized while the page loads gets a picture of its new size', () => {
  const d = desk(631, 1066, 1);
  d.resize(1600, 900);   // nothing else is ready yet, and nobody has set `changed`
  assert.deepEqual(d.pixels(), [1600, 900]);
  assert.equal(d.lens.aspect, 1600 / 900);
});

test("the picture has the screen's own pixels, also on another screen", () => {
  const d = desk(2752, 1152, 1.25); let told = 0; d.fit.changed = () => told++;
  assert.deepEqual(d.pixels(), [3440, 1440]);
  d.move(1); assert.deepEqual(d.pixels(), [2752, 1152]);
  d.move(1.5); assert.deepEqual(d.pixels(), [4128, 1728]);   // it keeps watching
  assert.equal(told, 2);
});

test('a limit on pixels keeps the shape, and a minimized window changes nothing', () => {
  const d = desk(1920, 1080, 2, 1920 * 1080);
  assert.deepEqual(d.pixels(), [1920, 1080]);
  d.fit.most = Infinity; assert.deepEqual(d.pixels(), [3840, 2160]);
  d.resize(0, 0); assert.deepEqual(d.pixels(), [3840, 2160]);
});
