// Everything that isn't printed plastic. Colors are linear reflectances from published
// measurements where they exist. Each surface also gets small-scale unevenness, because perfectly
// even surfaces are what gives computer graphics away.
//
// All of these share one shader: each part carries its own numbers in its vertex data, which keeps
// the number of shaders (and photo mode's start-up time) small. Boards and lit diffusers are the
// exceptions, with a shader each.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import { edgeLean, edgeRadius, type PartData } from './edges';
import { isPathTraced, localToViewNormal, noise1, noise3, partPosition, pixelSpan } from './noise';

const { vec3, vec4, float, mix, smoothstep, abs, fract, floor, hash, length, clamp, positionGeometry, normalGeometry, dot, step, max, uv } = T;

const mm = positionGeometry.mul(1000);
// Identical parts share one geometry, so what tells them apart is where they are.
const seed = fract(dot(partPosition, vec3(127.1, 311.7, 74.7)).mul(43.7));

/** Fades a pattern out once it's finer than about a pixel. */
const visible = (coord: any) => smoothstep(1.2, 0.35, pixelSpan(coord));

/** plain: molded or blasted. turned: rings around the part's axis. drawn: streaks along it. textured: the pebbled powder
 * coat of a print plate. */
export type Finish = 'plain' | 'turned' | 'drawn' | 'textured';
const FINISH: Record<Finish, number> = { plain: 0, turned: 1, drawn: 2, textured: 3 };

export interface Solid {
  /** Linear, 0 to 1. */
  color: [number, number, number];
  metalness?: number;
  roughness: number;
  finish?: Finish;
  /** Depth of the finish, 0 to 1. */
  depth?: number;
}

export const SOLIDS: Record<string, Solid> = {
  'black-steel': { color: [0.055, 0.053, 0.052], metalness: 0.85, roughness: 0.36, finish: 'turned', depth: 0.5 },
  'stainless': { color: [0.56, 0.54, 0.51], metalness: 1, roughness: 0.24, finish: 'turned', depth: 0.6 },
  'zinc-steel': { color: [0.58, 0.58, 0.59], metalness: 1, roughness: 0.30, finish: 'turned', depth: 0.4 },
  'bearing-steel': { color: [0.60, 0.59, 0.57], metalness: 1, roughness: 0.14, finish: 'turned', depth: 0.2 },
  'ground-steel': { color: [0.56, 0.55, 0.53], metalness: 1, roughness: 0.20, finish: 'drawn', depth: 0.5 },
  'gear-steel': { color: [0.42, 0.41, 0.40], metalness: 1, roughness: 0.32, finish: 'plain', depth: 0.4 },
  'aluminum': { color: [0.83, 0.84, 0.85], metalness: 1, roughness: 0.34, finish: 'plain', depth: 0.5 },
  'aluminum-black': { color: [0.022, 0.022, 0.024], metalness: 0.35, roughness: 0.40, finish: 'plain', depth: 0.7 },
  'extrusion-black': { color: [0.022, 0.021, 0.0205], metalness: 0.35, roughness: 0.38, finish: 'drawn', depth: 0.7 },
  'aluminum-red': { color: [0.42, 0.02, 0.02], metalness: 0.9, roughness: 0.30, finish: 'plain', depth: 0.5 },
  'brass': { color: [0.80, 0.55, 0.23], metalness: 1, roughness: 0.26, finish: 'turned', depth: 0.7 },
  'copper': { color: [0.86, 0.45, 0.31], metalness: 1, roughness: 0.28, finish: 'turned', depth: 0.6 },
  'nickel': { color: [0.62, 0.58, 0.52], metalness: 1, roughness: 0.17, depth: 0.1 },
  'gold': { color: [0.94, 0.67, 0.29], metalness: 1, roughness: 0.28, depth: 0.1 },
  'solder': { color: [0.66, 0.65, 0.63], metalness: 1, roughness: 0.30, depth: 0.6 },
  'fan-plastic': { color: [0.034, 0.034, 0.036], roughness: 0.38, depth: 0.35 },
  'blower-plastic': { color: [0.058, 0.058, 0.062], roughness: 0.34, depth: 0.35 },
  'black-plastic': { color: [0.021, 0.021, 0.022], roughness: 0.38, depth: 0.2 },
  'white-plastic': { color: [0.72, 0.70, 0.64], roughness: 0.38, depth: 0.15 },
  'epoxy-black': { color: [0.022, 0.022, 0.023], roughness: 0.55, depth: 0.5 },
  'ceramic': { color: [0.38, 0.29, 0.20], roughness: 0.45, depth: 0.3 },
  'silicone': { color: [0.045, 0.045, 0.048], roughness: 0.66, depth: 0.4 },
  'rubber': { color: [0.020, 0.020, 0.020], roughness: 0.70, depth: 0.7 },
  'wire-black': { color: [0.018, 0.018, 0.018], roughness: 0.48, depth: 0.2 },
  'wire-red': { color: [0.42, 0.012, 0.010], roughness: 0.46, depth: 0.2 },
  'ptfe': { color: [0.78, 0.79, 0.78], roughness: 0.33, depth: 0.1 },
  'pei': { color: [0.030, 0.026, 0.021], roughness: 0.46, finish: 'textured', depth: 0.8 },
  'sheet-metal': { color: [0.60, 0.60, 0.61], metalness: 1, roughness: 0.42, depth: 0.5 },
  'label': { color: [0.50, 0.50, 0.49], roughness: 0.35, depth: 0.1 },
  'panel-black': { color: [0.017, 0.017, 0.018], roughness: 0.30, depth: 0.12 },
  'chain-plastic': { color: [0.024, 0.024, 0.025], roughness: 0.46, depth: 0.3 },
  /** The printer's extrusions. Their color is a setting, so these numbers aren't used: see `frame`. */
  'frame': { color: [0, 0, 0], metalness: 0, roughness: 0, finish: 'drawn', depth: 0.7 },
};

/** The two finishes extrusions come in. */
export const FRAMES = {
  black: { color: [0.024, 0.0235, 0.0235], metalness: 0.35, roughness: 0.38 },
  silver: { color: [0.62, 0.63, 0.64], metalness: 0.9, roughness: 0.42 },
} as const;
export type FrameFinish = keyof typeof FRAMES;
/** What the extrusions look like now. */
export const frame = { color: T.uniform(new THREE.Color()), surface: T.uniform(new THREE.Vector2()) };
export function setFrame(name: FrameFinish) {
  const f = FRAMES[name];
  frame.color.value.setRGB(f.color[0], f.color[1], f.color[2]); frame.surface.value.set(f.metalness, f.roughness);
}
setFrame('black');
/** Stands in for a color: this part's color is a setting. */
const FRAME_CODE = 1_000_000;

/** The names the CAD converter gives the finishes it recognizes. */
const CAD_FINISH: Record<string, string> = {
  steel_black: 'black-steel', steel: 'stainless', steel_zinc: 'zinc-steel', magnet: 'nickel', brass: 'brass', ptfe: 'ptfe',
  nylon: 'white-plastic', rubber: 'rubber', aluminum_black: 'aluminum-black', aluminum: 'aluminum', copper: 'copper', silicone: 'silicone',
  plastic_black: 'black-plastic', plastic_white: 'white-plastic', panel_black: 'panel-black',
  // The power supply's cover and what's seen through its holes, and the solid-state relay's base.
  cad_d8d6d6: 'sheet-metal', cad_dddd0d: 'black-plastic', cad_c6c1bc: 'aluminum',
};

/** A solid for a name from the table, from the CAD converter, or for a plain CAD color (`cad_rrggbb`). */
export function solidFor(key: string): Solid {
  const known = SOLIDS[key] ?? SOLIDS[CAD_FINISH[key]];
  if (known) return known;
  const hex = /^(cad|metal)_([0-9a-f]{6})$/i.exec(key);
  if (!hex) return SOLIDS['black-plastic'];
  const c = new THREE.Color(`#${hex[2]}`);
  // Real pigments never reach pure black, pure white or full saturation.
  const l = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  const soft = (v: number) => THREE.MathUtils.clamp((v * 0.9 + l * 0.1) * 0.86, 0.014, 0.8);
  if (hex[1] === 'metal') return { color: [soft(c.r), soft(c.g), soft(c.b)], metalness: l < 0.1 ? 0.5 : 1, roughness: 0.32, finish: 'turned', depth: 0.4 };
  return { color: [soft(c.r), soft(c.g), soft(c.b)], roughness: 0.42, depth: 0.2 };
}

/** Packs a solid's numbers for its vertices: `a` = metalness, finish, depth, roughness; `b` = the color. */
export function solidData(s: Solid): PartData {
  const srgb = (v: number) => Math.round(99 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
  const q = (v: number, n: number) => Math.round(Math.min(Math.max(v, 0), 1) * n);
  return {
    a: q(s.metalness ?? 0, 15) + FINISH[s.finish ?? 'plain'] * 16 + q(s.depth ?? 0.2, 15) * 64 + q(s.roughness, 255) * 1024,
    b: s === SOLIDS.frame ? FRAME_CODE : srgb(s.color[0]) * 10000 + srgb(s.color[1]) * 100 + srgb(s.color[2]),
  };
}

export function solidMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial();
  m.name = 'solid';
  m.ior = 1.52;
  const a = floor(uv(1).y.add(0.5)).toVar(), b = floor(T.attribute('color', 'vec4').w.add(0.5)).toVar();
  const rough = floor(a.div(1024)).toVar(), a1 = a.sub(rough.mul(1024)).toVar();
  const depth = floor(a1.div(64)).toVar(), a2 = a1.sub(depth.mul(64)).toVar();
  const isFrame = step(FRAME_CODE - 0.5, b).toVar();
  const finish = floor(a2.div(16)).toVar(), metalness = mix(a2.sub(finish.mul(16)).div(15), frame.surface.x, isFrame);
  const roughness = mix(rough, frame.surface.y.mul(255), isFrame);
  const red = floor(b.div(10000)).toVar(), b1 = b.sub(red.mul(10000)).toVar(), green = floor(b1.div(100)).toVar();
  const color = mix(T.sRGBTransferEOTF(vec3(red, green, b1.sub(green.mul(100))).div(99)), frame.color, isFrame);
  const p = mm.add(seed.mul(37));

  const patches = noise1(p.mul(0.16)).mul(0.6).add(noise1(p.mul(0.7)).mul(0.4));
  m.metalnessNode = metalness;
  m.roughnessNode = clamp(roughness.div(255).add(patches.mul(0.08)), 0.05, 1);
  m.colorNode = vec4(color.mul(patches.mul(0.09).add(1)), 1);

  const isTurned = step(0.5, finish).mul(step(finish, 1.5)), isDrawn = step(1.5, finish).mul(step(finish, 2.5)), isTextured = step(2.5, finish), isPlain = step(finish, 0.5);
  // Plain: fine grain in every direction.
  const g = p.div(0.12);
  const grain = noise3(g).mul(0.10).mul(visible(g.x.add(g.y).add(g.z)));
  // Turned: rings around the part's own axis (local Z), spirals on its ends.
  const r = length(mm.xy);
  const facing = smoothstep(0.5, 0.9, abs(normalGeometry.z));
  const ring = mix(mm.z, r, facing).div(0.05);
  const rings = mix(vec3(0, 0, 1), vec3(mm.xy.div(max(r, 1e-3)), 0), facing).mul(hash(floor(ring).add(seed.mul(500)).add(4000)).sub(0.5)).mul(0.10).mul(visible(ring));
  // Drawn: long streaks along local Z.
  const streaks = noise3(vec3(mm.xy.div(0.08), mm.z.div(5))).mul(vec3(1, 1, 0)).mul(0.10).mul(visible(mm.x.add(mm.y).div(0.08)));
  // Textured: flattened blobs about half a millimeter across, over finer ones.
  const pebble = noise3(mm.mul(2.3)).add(noise3(mm.mul(5.1)).mul(0.6)).mul(0.30).mul(visible(mm.x.add(mm.y).add(mm.z).mul(2.3)));
  m.normalNode = localToViewNormal(normalGeometry.add(grain.mul(isPlain).add(rings.mul(isTurned)).add(streaks.mul(isDrawn)).add(pebble.mul(isTextured)).mul(depth.div(15))).add(edgeLean(edgeRadius.solid)));
  return m;
}

/**
 * Mirrors rectangular lamps as a flat sheet does: follows the mirrored ray to the lamp and sees whether it
 * hits. three.js's own way is made for rougher surfaces; seen nearly edge-on, a panel this smooth got streaks.
 */
class MirrorModel extends (THREE as any).PhysicalLightingModel {
  directRectArea(lamp: any, builder: any) {
    const { lightColor, lightPosition, halfWidth, halfHeight, reflectedLight } = lamp;
    super.directRectArea({ ...lamp, reflectedLight: { directDiffuse: reflectedLight.directDiffuse, directSpecular: vec3(0).toVar() } }, builder);
    const eye = T.positionViewDirection, normal = T.normalView, from = T.positionView, ray = T.reflect(eye.negate(), normal).toVar();
    const front = T.cross(halfHeight, halfWidth), facing = dot(ray, front), away = dot(lightPosition.sub(from), front).div(facing).toVar();
    const hit = from.add(ray.mul(away)).sub(lightPosition).toVar();
    // Blurred by the panel's gloss, or over a pixel where that's more.
    const covered = (half: any) => {
      const h = length(half), at = abs(dot(hit, half).div(h)).toVar(), soft = away.mul(0.004).max(pixelSpan(at)).max(1e-5);
      return clamp(h.sub(at).div(soft).add(0.5), 0, 1).add(clamp(h.add(at).div(soft).add(0.5), 0, 1)).sub(1).max(0);
    };
    const grazing = float(1).sub(dot(normal, eye).clamp(0, 1)).pow(5), mirrored = T.mix(T.specularColor, vec3(T.specularF90), grazing);
    reflectedLight.directSpecular.addAssign(lightColor.mul(mirrored).mul(covered(halfWidth)).mul(covered(halfHeight)).mul(away.greaterThan(0).and(facing.lessThan(0)).select(1, 0)));
  }
}

/** A clear acrylic panel: you see through it, it mirrors the room more the flatter you look, and its
 * sawn rim catches the light, which is what shows where a door is when you look straight through it. */
export function clearMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial();
  m.name = 'clear panel';
  (m as any).setupLightingModel = () => new MirrorModel();
  m.roughness = 0.045; m.ior = 1.49;
  m.color.setRGB(0, 0, 0);
  // Reflections add to what's behind the panel instead of being thinned out with it.
  m.transparent = true; m.depthWrite = false;
  m.blending = THREE.CustomBlending;
  m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor; m.blendSrcAlpha = THREE.OneFactor; m.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
  const facing = abs(dot(T.normalView, T.positionViewDirection)).clamp(0.08, 1);
  /** 1 is there, 0 is gone. */
  const shown = T.uniform(1);
  m.specularIntensityNode = shown;
  const inside = T.uv(1).sub(abs(T.uv(0))), rim = inside.x.min(inside.y);   // mm from the nearest side
  const wide = pixelSpan(rim).max(0.01);
  const edge = smoothstep(wide.mul(0.75).max(1.6), wide.mul(-0.25), rim).toVar();
  const film = float(0.08).div(facing).add(float(1).sub(facing).pow(5).mul(0.5)).min(0.7);
  const rims = vec3(0.17, 0.18, 0.185).mul(edge).mul(shown);
  // Photo mode only looks at the panel on a share `film` of its rays, so those have to mirror more than the
  // panel does, or its reflections come out ten times too weak: a metal as bright as is missing.
  const mirrored = float(1).sub(facing).pow(5).mul(0.96).add(0.04).div(film).min(1);
  m.colorNode = T.Fn((_: any, builder: any) => vec4(isPathTraced(builder) ? mix(vec3(mirrored), rims, edge) : rims, 1))();
  m.metalnessNode = T.Fn((_: any, builder: any) => (isPathTraced(builder) ? float(1).sub(edge) : float(0)))();
  m.opacityNode = mix(film, float(0.45), edge).mul(shown);
  // Only photo mode reads this: what each of a panel's two faces takes from a lamp's light. The path tracer
  // doesn't ask `opacityNode` on the way to a lamp, so at 1 the panels would keep the lamps' light out.
  m.opacity = 0.05;
  m.userData.shown = shown;
  return m;
}

/** Solder mask over copper: faint raised tracks, vias and a satin coat. `color` holds the mask color. */
export function boardMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial();
  m.name = 'board';
  m.roughness = 0.34; m.ior = 1.55;
  const mask = T.attribute('color', 'vec4').rgb;
  const track = mask.mul(1.9).add(0.002);
  const p = mm;
  // The largest face direction picks which two axes carry the tracks.
  const n = abs(normalGeometry);
  const q = mix(mix(p.yz, p.xz, step(n.x, n.y)), p.xy, step(max(n.x, n.y), n.z));
  const cell = q.div(1.27);
  const id = floor(cell);
  const h = hash(id.x.mul(57).add(id.y.mul(131)).add(4000));
  const f = fract(cell).sub(0.5);
  const line = (d: any) => smoothstep(0.17, 0.13, abs(d));
  const pick = mix(mix(line(f.y), line(f.x), step(0.42, h)), line(f.x.sub(f.y).mul(0.7071)), step(0.78, h));
  // Copper areas have square edges, and hardly show through the mask.
  const plane = step(0.35, noise1(vec3(floor(q.div(2.54)).mul(0.178), 0.5)).add(0.5));
  const isVia = step(0.90, hash(id.x.mul(17).add(id.y.mul(911)).add(9000)));
  const via = smoothstep(0.20, 0.16, length(f)).mul(isVia);
  const hole = smoothstep(0.10, 0.07, length(f)).mul(isVia);
  const seen = visible(cell.x.add(cell.y));
  m.colorNode = vec4(mix(mix(mask, track, pick.mul(plane).mul(seen).max(plane.mul(0.09))), vec3(0.004), hole.mul(seen)), 1);
  m.roughnessNode = clamp(float(0.32).add(noise1(p.mul(0.4)).mul(0.05)).add(via.mul(0.08)), 0.1, 1);
  m.normalNode = localToViewNormal(normalGeometry.add(noise3(p.mul(2.2)).mul(0.012)));
  return m;
}

export const BOARDS: Record<string, [number, number, number]> = {
  'board-black': [0.010, 0.011, 0.012],
  'board-green': [0.008, 0.075, 0.030],
  'board-red': [0.16, 0.012, 0.012],
};

/** A light-spreading plastic part with an LED behind it. */
export function diffuserMaterial() {
  const m = new THREE.MeshPhysicalNodeMaterial();
  m.name = 'led-diffuser';
  m.color.setRGB(0.80, 0.80, 0.78);
  m.roughness = 0.30; m.ior = 1.46;
  const glow = T.uniform(new THREE.Color().setRGB(1.0, 0.90, 0.80));
  const level = T.uniform(1);
  // Brighter in the middle, where the LED sits, and warmer toward the thin edges.
  const facing = clamp(dot(T.normalView, T.positionViewDirection), 0, 1);
  const cloud = noise1(mm.mul(0.22)).mul(0.12).add(1);
  m.emissiveNode = glow.mul(level).mul(facing.mul(0.55).add(0.45)).mul(cloud);
  m.userData.glow = glow;
  m.userData.level = level;
  return m;
}
