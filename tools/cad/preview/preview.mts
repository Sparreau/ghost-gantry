// Shows the converted CAD moving on web/src/rig, or takes pictures of it. Needs "npm ci" in web/mock.
//
//   node tools/cad/preview/preview.mts                      http://127.0.0.1:28112/, to look around
//   node tools/cad/preview/preview.mts --shots shots.json   pictures in local/renders, then ends
//
//   --structure file   default catalog/voron24-330/structure.json
//   --lod 1            show the models' middle detail level
//
// shots.json: [{"name", "pose": {"xyz", "gantry", "tap"}, "view": {"eye", "at", "fov", "hide"}}],
// in printer axes, mm. `hide` is a pattern on CAD paths, to look inside.
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { arg, browse, local, root, serve } from './serve.mts';

const port = Number(arg('port', '28112')), url = `http://127.0.0.1:${port}/?lod=${arg('lod', '0')}`;
const stop = await serve(port, { '/structure.json': resolve(arg('structure', join(root, 'catalog/voron24-330/structure.json'))) });
if (!arg('shots')) console.log(url);
else {
  const shots = JSON.parse(readFileSync(arg('shots'), 'utf8')) as { name: string; pose?: object; view: object }[];
  const out = join(local, 'renders'); mkdirSync(out, { recursive: true });
  const failed = await browse(url, async (page) => {
    await page.waitForFunction('window.preview && window.preview.ready', { timeout: 170_000 });
    console.log(await page.evaluate('`models loaded in ${(preview.loaded / 1000).toFixed(1)} s, ${preview.attached.moved} nodes placed, missing: ${preview.attached.missing.join(", ") || "none"}`'));
    for (const s of shots) {
      const info = await page.evaluate(`preview.shot(${JSON.stringify(s.pose ?? {})}, ${JSON.stringify(s.view)})`);
      const file = join(out, `${s.name}.png`); await page.screenshot({ path: file });
      console.log(`${file}: ${info.triangles.toLocaleString('en-US')} triangles, ${info.calls} draws, rig update ${info.cost.toFixed(2)} ms`);
    }
  });
  await stop();
  process.exitCode = failed ? 1 : 0;
}
