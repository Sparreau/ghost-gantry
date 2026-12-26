// Downloads the CC0 models and textures the workshop room uses, from Poly Haven, into
// local/scene-assets/<name>/ in the main checkout, with their source and license noted.
//   node tools/room/fetch.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
const out = join(dirname(common), 'local', 'scene-assets');
const MODELS = ['desk_lamp_arm_01', 'cardboard_box_01', 'pliers', 'screwdriver', 'potted_plant_04'];
const TEXTURES = ['oak_veneer_01', 'painted_plaster_wall', 'laminate_floor_02'];
const RES = '1k';
const headers = { 'User-Agent': 'asset-fetch/1.0' };

const get = async (url, file) => {
  if (existsSync(file)) return;
  if (new URL(url).hostname !== 'dl.polyhaven.org') throw new Error(`unexpected host: ${url}`);
  mkdirSync(dirname(file), { recursive: true });
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  writeFileSync(file, Buffer.from(await r.arrayBuffer()));
};

for (const id of [...MODELS, ...TEXTURES]) {
  const dir = join(out, id);
  const files = await (await fetch(`https://api.polyhaven.com/files/${id}`, { headers })).json();
  if (MODELS.includes(id)) {
    const g = files.gltf[RES].gltf;
    await get(g.url, join(dir, `${id}.gltf`));
    for (const [path, f] of Object.entries(g.include)) {
      const to = resolve(dir, path);
      if (!to.startsWith(resolve(dir))) throw new Error(`path leaves the folder: ${path}`);
      await get(f.url, to);
    }
  } else {
    for (const [map, name] of [['Diffuse', 'color'], ['nor_gl', 'normal'], ['Rough', 'rough']]) await get(files[map][RES].jpg.url, join(dir, `${name}.jpg`));
  }
  writeFileSync(join(dir, 'SOURCE.txt'), `Source: https://polyhaven.com/a/${id}\nLicense: CC0 1.0 (public domain), https://polyhaven.com/license\nResolution: ${RES}\n`);
  console.log(id);
}
