// Measures how long the live view takes to draw by quality and view, while the printer prints and the
// camera moves.
//   node tools/timing.mjs [--query <page query>] [--beads <file in local/beads>] [--quality high,ultra] [--size 2752x1152 --scale 1.25]
// For a printer that moves, start one: `node mock/server.mts --port 28290 --stage Printing`, and give
// `--query "printer=voron-24&state=ws%3A%2F%2F127.0.0.1%3A18290%2Fstate"`. `--beads` puts a big print on
// its bed, which then grows by two beads a frame.
// "graphics" is the graphics card's own clock, "processor" is our code on the main thread, and
// "frame" is the time between frames with the frame rate cap off. Medians of 200 frames.
import { cpus } from 'node:os';
import { open } from './shots.mjs';

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? d : process.argv[i + 1]; };
const [width, height] = arg('size', '2560x1440').split('x').map(Number), query = arg('query', ''), beads = arg('beads', '');
const s = await open({ uncapped: true, width, height, scale: Number(arg('scale', 1)), query: `?timing${query ? `&${query}` : ''}` });
const views = arg('views', 'printer,toolhead,nozzle,belts,drives,gears,electronics').split(',');
/** How busy the whole PC's processor was since the last call, in percent. */
let was = cpus(); const load = () => { const now = cpus(), sum = (l) => l.reduce((a, c) => { for (const k in c.times) a[k] = (a[k] ?? 0) + c.times[k]; return a; }, {}), a = sum(was), b = sum(now); was = now; const all = Object.keys(b).reduce((n, k) => n + b[k] - a[k], 0); return Math.round(100 * (1 - (b.idle - a.idle) / all)); };
try {
  await s.page.screenshot({ path: 'NUL' }).catch(() => {});   // headless Chrome draws nothing until the first screenshot
  console.log(await s.page.evaluate(() => { const i = window.sim.renderer.backend.device.adapterInfo; return `${i.vendor} ${i.architecture} ${i.description}, ${window.sim.renderer.domElement.width}x${window.sim.renderer.domElement.height}`; }));
  if (query.includes('state=')) await s.page.waitForFunction(() => window.sim.link?.status === 'live', null, { timeout: 20000 });
  console.log(await s.page.evaluate(async (file) => {
    const { print } = window.sim; if (!file) return `${print.shown} beads`;
    const bytes = new Uint8Array(await (await fetch(`/local/beads/${file}`)).arrayBuffer()), n = bytes.length / 32, show = print.show.bind(print), add = print.add.bind(print);
    print.clear(); print.add = () => {};
    for (let i = 0; i < n; i += 32000) add(bytes.subarray(i * 32, Math.min(n, i + 32000) * 32), i);
    let k = 0; print.show = (_, state) => show(n - 4000 + (k += 2) % 4000, state);
    return `${n} beads, growing`;
  }, beads));
  for (const q of arg('quality', 'low,medium,high,ultra').split(',')) {
    const row = [];
    for (const v of views) { load(); row.push(await s.page.evaluate(async ([q, v]) => {
      const sim = window.sim, live = sim.live, back = sim.renderer.backend, up = sim.THREE.Object3D.DEFAULT_UP;
      sim.setView(v); if (live.quality !== q) live.setQuality(q);
      await new Promise((r) => setTimeout(r, 2500));   // the camera flies there
      const graphics = [], processor = [], frame = [], waits = [], draw = live.render; let n = 0, last = 0;
      live.render = function () {
        n++; const on = n > 60, timer = on && n % 3 === 0 ? back.beginTimer() : null, t = performance.now();
        if (on && last) frame.push(t - last); last = t;
        const drew = draw.call(live);
        if (on) processor.push(performance.now() - t);
        if (timer) waits.push(back.endTimer(timer).then((r) => r && graphics.push(r.delta)));
        return drew;
      };
      await new Promise((done) => { const step = () => {
        const p = sim.camera.position.clone().sub(sim.controls.target).applyAxisAngle(up, Math.sin(performance.now() / 700) * 0.004);
        sim.camera.position.copy(p.add(sim.controls.target)); live.disturb(true); if (n >= 260) done(); else requestAnimationFrame(step);
      }; step(); });
      live.render = draw;
      await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 1500))]);
      const mid = (a) => +[...a].sort((x, y) => x - y)[a.length >> 1]?.toFixed(1), slow = (a) => +[...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)]?.toFixed(1);
      return { g: mid(graphics), c: mid(processor), f: mid(frame), s: slow(frame) };
    }, [q, v])); row.at(-1).l = load(); }
    console.log(q.padEnd(7), views.map((v, i) => `${v}: graphics ${row[i].g}, processor ${row[i].c}, frame ${row[i].f} (95%: ${row[i].s}), PC ${row[i].l}% busy`).join('\n        '), `\n        slowest view: ${(1000 / Math.max(...row.map((r) => r.f))).toFixed(0)} frames a second`);
  }
} finally { await s.close(); }
