// Opens every printer's page with the printer off, whatever is running now, and checks that it looks
// like one: all in place and of a sensible size, its spools in their lanes, no light, no heat, no
// print. Then once more after a printer that was printing. Run it after a change to what's drawn from
// a simulator's frames.
//   node tools/off-check.mjs [out folder]          PAGE is another copy of the page
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from './shots.mjs';

const out = process.argv[2] && resolve(process.argv[2]), MOCK = 28294; if (out) mkdirSync(out, { recursive: true });
/** No printer answers, except the one at `but`. */
const off = (but) => async (page) => {
  await page.routeWebSocket((u) => u.pathname === '/state' && u.port !== String(but), (ws) => ws.close());
  await page.route('**/moonraker/**', (r) => r.fulfill({ status: 503, json: { error: { message: 'off' } } }));
};
const expected = /\/state' failed|status of 503|WebSocket connection/;

/** In the page: what's wrong with a printer that's off, and how it stands. */
const look = (id) => {
  const { THREE, printer, rig, print, caseLight, leds, room, scene } = window.sim, wrong = [], box = new THREE.Box3(), m = new THREE.Matrix4(), size = new THREE.Vector3(), middle = new THREE.Vector3();
  if (window.sim.state) wrong.push('it still has a state');
  scene.updateMatrixWorld(true);
  const whole = new THREE.Box3().setFromObject(rig.axes, false), near = new THREE.Vector3(); printer.bounds.getCenter(near).applyMatrix4(printer.root.matrixWorld);
  let drawn = 0;
  for (const [mesh, s] of printer.batches.seats) {
    if (s.hidden) continue; drawn++;
    const { batch, id } = s.slot; batch.getMatrixAt(id, m).premultiply(batch.matrixWorld);
    box.copy(mesh.geometry.boundingBox ?? (mesh.geometry.computeBoundingBox(), mesh.geometry.boundingBox)).applyMatrix4(m); box.getSize(size); box.getCenter(middle);
    // The tallest printer's frame is 0.75 m, and the row of lanes beside it 1 m wide.
    if (![...size, ...middle].every(Number.isFinite) || Math.max(...size) > 1.1 || middle.distanceTo(near) > 1.4) wrong.push(`"${mesh.name}" is ${size.toArray().map((v) => v.toFixed(2))} m, ${middle.distanceTo(near).toFixed(2)} m away`);
  }
  for (const root of [printer.root, printer.changer?.stand]) root?.traverseVisible((o) => {
    if (!o.isMesh || o.isInstancedMesh || o.isBatchedMesh || o.geometry.isInstancedBufferGeometry || o.name === 'bead being laid') return;
    const e = o.matrixWorld.elements; if (!e.every(Number.isFinite)) wrong.push(`"${o.name}" is nowhere`);
  });
  const lanes = printer.changer?.lanes ?? [], bad = lanes.filter(({ spool: s }) => s.radius === null || s.radius < 0.03 || s.radius > 0.11 || s.winding.geometry.attributes.position.count < 9);
  if (bad.length) wrong.push(`${bad.length} of ${lanes.length} spools are missing or the wrong size`);
  const colors = lanes.map(({ spool: s }) => [0, 1, 2].map((k) => s.winding.geometry.attributes.color.array[k].toFixed(3)).join()); if (new Set(colors).size < lanes.length) wrong.push('spools share a color');
  const lit = rig.lights.filter((l) => l.color.r + l.color.g + l.color.b > 0).length; if (lit) wrong.push(`${lit} LEDs are lit`);
  if (caseLight.light.intensity > 0) wrong.push('the case light is on');
  if (rig.displays.some((d) => d.on.value)) wrong.push('the display is on');
  if (print.shown || print.laying.visible) wrong.push('there is a print');
  const at = [...rig.bodies].map(([name, g]) => `${name} ${g.matrixWorld.elements.slice(12, 15).map((v) => v.toFixed(4))}`).join('; ');
  return { wrong, drawn, spools: lanes.length, stands: `${id} ${at} ${colors}`, whole: whole.isEmpty() };
};

let failed = 0; const alone = {};
const say = (name, r, errors) => { const all = [...r.wrong, ...errors]; if (all.length) failed++; console.log(`${all.length ? 'FAIL' : 'PASS'} ${name}: ${r.drawn} parts${r.spools ? `, ${r.spools} spools` : ''}${all.map((w) => `\n     ${w}`).slice(0, 8).join('')}`); };
const errorsOf = (log) => [...new Set(log.filter((l) => /^\[error\]|pageerror/.test(l) && !expected.test(l)))].map((l) => l.slice(0, 200));
const settled = (page) => page.waitForFunction(() => window.sim.live.done || window.sim.live.frames > 150, null, { timeout: 60000 }).catch(() => {});

const first = await open({ width: 1600, height: 900, query: '?printer=voron-24', bare: false, before: off() }), ids = await first.page.$$eval('select[aria-label="Simulated printer"] option', (l) => l.map((o) => o.value)); await first.close();
for (const id of ids) {
  const s = await open({ width: 1600, height: 900, query: `?printer=${id}`, bare: false, before: off() });
  try { await settled(s.page); const r = await s.page.evaluate(look, id); alone[id] = r.stands; say(`${id}, off`, r, errorsOf(s.log)); if (out) await s.page.screenshot({ path: join(out, `off-${id}.png`) }); } finally { await s.close(); }
}

const mock = spawn(process.execPath, ['server.mts', '--port', String(MOCK), '--stage', 'Printing'], { cwd: fileURLToPath(new URL('../mock', import.meta.url)), stdio: 'ignore' });
try {
  const s = await open({ width: 1600, height: 900, query: `?printer=${ids[0]}&state=ws://127.0.0.1:${MOCK}/state`, bare: false, before: off(MOCK) });
  try {
    await s.page.waitForFunction(() => window.sim.print.shown > 40 && window.sim.state, null, { timeout: 60000 });
    for (const id of ids.slice(1)) {
      await s.page.selectOption('select[aria-label="Simulated printer"]', id);
      await s.page.waitForFunction((name) => !window.sim.print.shown && window.sim.pictured && !document.querySelector('canvas.hold') && !!window.sim.printer.changer === name, id === 'ten-color', { timeout: 90000 }); await settled(s.page);
      const r = await s.page.evaluate(look, id); if (r.stands !== alone[id]) r.wrong.push('it stands differently than when its page is opened'); say(`${id}, off, after ${ids[0]} was printing`, r, errorsOf(s.log)); if (out) await s.page.screenshot({ path: join(out, `off-${id}-after.png`) });
    }
  } finally { await s.close(); }
} finally { mock.kill(); }
process.exitCode = failed ? 1 : 0;
