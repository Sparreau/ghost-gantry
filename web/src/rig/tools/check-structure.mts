// Checks a structure.json before the rig gets it:
//
//   node web/src/rig/tools/check-structure.mts <structure.json> [machine.glb toolhead.glb]
//
// Give both models or neither: a structure names parts of both, so with one the other's are "no node".
//
// 1. Against the schema, when ajv is installed (web/mock has it).
// 2. Cross-references, belts in their planes, nozzle and pose.
// 3. By running it: belt length over the whole build area, and what each motor turns.
// 4. Given the models: every node named in the file exists in them, once.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Curve, chainPivots } from '../chain-path.ts';
import { Kinematics, nudge } from '../kinematics.ts';
import { apply, rotate, unit } from '../math.ts';
import { drivesOf, problems, type Structure, type V3 } from '../structure.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The JSON part of a .glb. */
function readGlb(path: string): { nodes: { name?: string; children?: number[]; extras?: { cad_path?: string } }[] } {
  const b = readFileSync(path);
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error(`${path} isn't a .glb file`);
  return JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString('utf8'));
}

/** Every node a structure mentions, and where. */
export function mentions(s: Structure): [string, string][] {
  const out: [string, string][] = [];
  const take = (who: string, list?: string[]) => list?.forEach((n) => out.push([who, n]));
  take('model.without', s.model?.without);
  s.bodies.forEach((b) => take(`body ${b.id}`, b.nodes)); s.motors.forEach((m) => take(`motor ${m.id}`, m.nodes));
  s.wheels.forEach((w) => take(`wheel ${w.id}`, w.nodes)); s.belts.forEach((b) => take(`belt ${b.id}`, b.nodes));
  s.rails?.forEach((r) => take(`rail ${r.id}`, r.nodes));
  s.carriages?.forEach((c) => { take(`carriage ${c.id}`, c.nodes); take(`carriage ${c.id}`, c.ball_nodes); });
  s.fans?.forEach((f) => take(`fan ${f.id}`, f.nodes));
  s.chains?.forEach((c) => { take(`chain ${c.id}`, c.nodes); take(`chain ${c.id}`, c.link_node ? [c.link_node] : undefined); });
  s.lights?.forEach((l) => take(`light ${l.stream}[${l.index ?? 0}]`, l.nodes)); s.displays?.forEach((d) => take(`display ${d.id}`, d.nodes));
  s.hot?.forEach((h) => take(`hot ${h.stream}`, h.nodes));
  return out;
}

export async function check(path: string, models: string[] = []): Promise<{ errors: string[]; notes: string[] }> {
  const errors: string[] = [], notes: string[] = [];
  const s = JSON.parse(readFileSync(path, 'utf8')) as Structure;

  try {
    const need = createRequire(new URL('../../../mock/package.json', import.meta.url));
    const Ajv = need('ajv/dist/2020').default;
    const schema = JSON.parse(readFileSync(new URL('../../../../catalog/voron24/structure.schema.json', import.meta.url), 'utf8'));
    const ajv = new Ajv({ allErrors: true, strict: false });
    const valid = ajv.compile(schema);
    if (!valid(s)) for (const e of valid.errors!.slice(0, 40)) errors.push(`schema: ${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`);
  } catch (e) {
    if ((e as { code?: string }).code !== 'MODULE_NOT_FOUND') throw e;
    notes.push(`schema not checked: run "npm install" in ${here}../../../mock first`);
  }
  if (errors.length) return { errors, notes };
  errors.push(...problems(s));
  if (errors.length) return { errors, notes };

  const k = new Kinematics(s), rest = k.restState();
  for (const b of k.belts) {
    const turns = b.path.touches.map((t, i) => (b.wheels[i] < 0 ? '' : `${s.wheels[b.wheels[i]].id} ${((t.wrap * 180) / Math.PI).toFixed(0)}\u00b0`)).filter(Boolean);
    notes.push(`belt ${b.belt.id}: ${b.restLength.toFixed(1)} mm, ${(b.restLength / (b.belt.pitch ?? 2)).toFixed(1)} teeth, round ${turns.join(', ')}`);
    b.path.touches.forEach((t, i) => { if (t.wrap > 5.5) errors.push(`belt ${b.belt.id}: goes ${((t.wrap * 180) / Math.PI).toFixed(0)}\u00b0 round "${s.wheels[b.wheels[i]].id}". Is teeth_side or contact the wrong way round?`); });
  }
  const { min, max } = s.build, worst = new Map<string, [number, V3]>(), short = new Map<string, [number, V3]>(), taut = new Map<string, [number, V3, number]>();
  const chains = (s.chains ?? []).filter((c) => c.kind === 'chain').map((c) => ({ c, out: new Curve(Math.round(c.length / (c.pitch ?? 15)) + 1) }));
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) for (let n = 0; n <= 3; n++) {
    const p: V3 = [min[0] + ((max[0] - min[0]) * i) / 6, min[1] + ((max[1] - min[1]) * j) / 6, min[2] + ((max[2] - min[2]) * n) / 3];
    k.update({ ...rest, xyz: p, gantry: [p[2], p[2], p[2], p[2]] });
    for (const b of k.belts) {
      const d = Math.abs(b.path.length - b.restLength);
      if (d > (worst.get(b.belt.id)?.[0] ?? -1)) worst.set(b.belt.id, [d, p]);
    }
    for (const c of (s.chains ?? []).filter((q) => q.kind === 'cable')) {
      const a = apply(k.body(c.from.body), c.from.at), b = apply(k.body(c.to.body), c.to.at), apart = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (apart > (taut.get(c.id)?.[0] ?? -1)) taut.set(c.id, [apart, p, c.length]);
    }
    for (const { c, out } of chains) {
      const from = k.body(c.from.body), { miss } = chainPivots(apply(from, c.from.at), apply(k.body(c.to.body), c.to.at), unit(rotate(from, c.from.dir)), c.length / (out.count - 1), out);
      if (miss > (short.get(c.id)?.[0] ?? -1)) short.set(c.id, [miss, p]);
    }
  }
  for (const [id, [d, p, length]] of taut) (d > length * 0.98 ? errors : notes).push(`cable ${id}: ${length} mm long, its ends up to ${d.toFixed(0)} mm apart, at X${p[0].toFixed(0)} Y${p[1].toFixed(0)} Z${p[2].toFixed(0)}${d > length * 0.98 ? '. It needs to be longer' : ''}`);
  for (const [id, [d, p]] of short) (d > 0.5 ? errors : notes).push(`chain ${id}: its last link is up to ${d.toFixed(2)} mm from its end${d > 0.05 ? `, at X${p[0].toFixed(0)} Y${p[1].toFixed(0)} Z${p[2].toFixed(0)}` : ''}${d > 0.5 ? '. It needs more links' : ''}`);
  for (const [id, [d, p]] of worst) (d > 0.05 ? errors : notes).push(`belt ${id}: length changes by up to ${d.toFixed(4)} mm, at X${p[0].toFixed(0)} Y${p[1].toFixed(0)} Z${p[2].toFixed(0)}${d > 0.05 ? ' (more than 0.05)' : ''}`);

  s.motors.forEach((m, i) => {
    const d = drivesOf(m);
    if (!d || d === 'extruder') { notes.push(`motor ${m.id}: positive is ${k.motorSigns[i] > 0 ? 'right' : 'left'}-handed about its axis`); return; }
    if (!k.motorTurnsPerMm[i]) { errors.push(`motor ${m.id}: isn't connected to a belt that moves ${d}. Is a "shaft" missing?`); return; }
    k.update(rest); const before = k.wheelAngles.slice();
    const moved = nudge(rest, d, 1); moved.motors = { ...rest.motors, [m.id]: k.motorTurnsPerMm[i] * 2 * Math.PI };
    k.update(moved);
    const turned = s.wheels.filter((_, w) => Math.abs(k.wheelAngles[w] - before[w]) > 0.02).map((w) => w.id);
    notes.push(`motor ${m.id}: ${(1 / k.motorTurnsPerMm[i]).toFixed(3)} mm of ${d} a turn, ${k.motorSigns[i] > 0 ? 'right' : 'left'}-handed; turns ${turned.join(', ')}`);
  });

  if (models.length) {
    const names = new Map<string, number>(), paths = new Set<string>();
    for (const f of models) {
      const { nodes } = readGlb(f), plain = (n: { name?: string }) => (n.name ?? '').replace(/__lod\d+$/, ''), count = (name: string) => names.set(name, (names.get(name) ?? 0) + 1);
      for (const n of nodes) {
        if (!/__lod[1-9]\d*$/.test(n.name ?? '')) count(plain(n));
        if (n.extras?.cad_path) paths.add(n.extras.cad_path);
        // As the rig finds the import's own groups: "gantry/y_chain_end".
        for (const c of n.children ?? []) if (!nodes[c].extras?.cad_path && !/__lod\d+$/.test(nodes[c].name ?? '')) count(`${plain(n)}/${plain(nodes[c])}`);
      }
    }
    const all = [...paths];
    for (const [who, n] of mentions(s)) {
      if (paths.has(n) || all.some((p) => p.startsWith(`${n}/`)) || names.get(n) === 1) continue;
      errors.push(names.get(n) ? `${who}: "${n}" is the name of ${names.get(n)} nodes; use its cad_path` : `${who}: no node "${n}"`);
    }
    notes.push(`${mentions(s).length} node references checked against ${names.size} names and ${paths.size} CAD paths`);
  }
  return { errors, notes };
}

if (import.meta.main) {
  const [file, ...models] = process.argv.slice(2);
  if (!file) { console.error('usage: node check-structure.mts <structure.json> [machine.glb toolhead.glb]   (both models or neither: the structure names parts of both)'); process.exit(2); }
  const { errors, notes } = await check(file, models);
  for (const n of notes) console.log(`  ${n}`);
  for (const e of errors) console.log(`WRONG ${e}`);
  console.log(errors.length ? `${errors.length} problem${errors.length > 1 ? 's' : ''}` : 'OK');
  process.exit(errors.length ? 1 : 0);
}
