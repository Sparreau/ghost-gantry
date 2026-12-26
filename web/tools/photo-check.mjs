// Checks that photo mode works: takes a small photo of the closed printer, whose panels, plastics,
// lights and print need every material's shader. Run it after any change to the scene or a material.
//   node tools/photo-check.mjs [out.png] [--query <page query>] [--size 1280x720] [--samples 3]
import { open } from './shots.mjs';

const arg = (name, d) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? d : process.argv[i + 1]; };
const [width, height] = arg('size', '1280x720').split('x').map(Number), want = Number(arg('samples', 3)), out = process.argv[2]?.endsWith('.png') ? process.argv[2] : null;
const s = await open({ width, height, query: `?${arg('query', '')}`, bare: false });
const now = () => s.page.evaluate(() => [window.sim.photo.stage, window.sim.photo.samples]);
let ready = 0, got = 0, told = 0; const began = Date.now(), since = () => (Date.now() - began) / 1000;
try {
  // What the simulator shows, such as the spools, belongs in the photo; without one running it does without.
  await s.page.waitForFunction(() => window.sim.link?.status === 'live' && window.sim.state, null, { timeout: 5000 }).catch(() => {});
  await s.page.click('button:text-is("Photo")');
  while (since() < 150 && got < want) {
    const [stage, samples] = await now(); got = samples; if (stage === 'rendering' && !ready) ready = since();
    if (s.log.some((l) => /compute pipeline|Photo mode shader failed/i.test(l))) break;
    if (process.env.SAY && Date.now() - told > 5000) { told = Date.now(); console.log(since().toFixed(0), stage, samples.toFixed(2)); }
    await new Promise((r) => setTimeout(r, 250));
  }
  const took = since(); if (out) await s.page.screenshot({ path: out });
  const errors = s.log.filter((l) => /^\[error\]|pageerror/.test(l)), alone = errors.filter((l) => /\/state' failed.*ERR_CONNECTION_REFUSED/.test(l)).length, wrong = errors.length - alone;
  console.log(`${got >= want && !wrong ? 'PASS' : 'FAIL'}: ${got.toFixed(1)} samples in ${took.toFixed(0)} s, ${ready.toFixed(0)} s of them preparing; ${wrong} errors${alone ? '; no simulator running' : ''}`);
  process.exitCode = got >= want && !wrong ? 0 : 1;
} finally { await s.close(); }
