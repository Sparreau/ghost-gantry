// The surface of an FDM print, computed from the part's own print-frame position.
//
// Every printed mesh is stored in its print frame: Z up from the bed, origin on the bed, meters.
// From the height and the slope of the CAD surface this rebuilds what the printer really made:
// - walls: a stack of beads, each with a rounded side, 0.2 mm apart;
// - slopes: steps, whose flat treads get wider as the surface levels out (the contour lines you
//   see on a Stealthburner's hood), with perimeter lines on wide treads;
// - flat tops: solid infill lines at 45 degrees; flat bottoms: the bed's texture.
// The result is a normal, a cavity term (the dark line between beads) and a gloss variation.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import { edgeLean, edgeRadius, type PartData } from './edges';
import { frameSeed, isPathTraced, localToViewNormal, noise1, noise3, patternShare, pixelNoise, pixelSpan, settling } from './noise';

const { Fn, float, vec2, vec3, vec4, mix, smoothstep, floor, fract, abs, sign, length, sqrt, clamp, hash, max, min, uniform, positionGeometry, normalGeometry, uv, select, dot, normalize } = T;

export const printSettings = {
  layer: uniform(0.2),      // mm
  line: uniform(0.42),      // mm, extrusion width
  bulge: uniform(0.74),     // sine of the steepest bead angle on a wall; 0 is perfectly smooth
  topBulge: uniform(0.26),  // the same for lines on a flat top
  wobble: uniform(1),       // how uneven the beads are
};

/** Returns vec4(normal in the part's space, cavity 0..1 + 2 * how much finer-than-a-pixel relief was left out, in 1/64). */
const beadSurface = Fn(([posMM, n, seed, seam]: any[], builder: any) => {
  const S = printSettings;
  const p = posMM;
  const nz = n.z.toVar();
  const nxy = length(n.xy).max(1e-4).toVar();
  const out = vec3(n.xy.div(nxy), 0).toVar();       // straight out from the wall, level with the bed
  const along = vec3(out.y.negate(), out.x, 0).toVar(); // the way the nozzle travelled
  const up = select(nz.greaterThanEqual(0), float(1), float(-1)).toVar();

  // Layers aren't perfectly level or evenly squashed.
  const sag = noise1(vec3(p.xy.mul(0.11), p.z.mul(0.35).add(seed.mul(31)))).mul(0.10).mul(S.wobble);
  const heightRaw = p.z.div(S.layer).add(sag).toVar();
  const span = pixelSpan(heightRaw).toVar();
  // Beads thinner than a pixel: look at a random height inside the pixel and let time average it.
  const u = heightRaw.add(pixelNoise(1).sub(0.5).mul(min(span, 6)).mul(settling)).toVar();
  const layer = floor(u).toVar();
  const t = u.sub(layer).toVar();
  const rnd = hash(layer.add(seed.mul(977))).toVar();
  const rnd2 = hash(layer.add(seed.mul(977)).add(4000)).toVar();

  // Share of the visible surface that is bead side; the rest is tread.
  const a = clamp(nxy.mul(nxy), 0.0001, 1).toVar();
  const tt = select(nz.greaterThanEqual(0), t, t.oneMinus()).toVar();

  // Unevenness along the bead: a slow swell that neighboring layers half share, and faint ringing
  // from the motion system, which repeats on every layer. Short streaks would look like wood.
  const travel = dot(p.xy, along.xy);
  const swell = noise3(vec3(p.xy.mul(0.10), layer.mul(0.37).add(seed.mul(7)))).toVar();
  const ripple = noise1(vec3(p.xy.mul(0.62), seed.mul(19))).toVar();

  const c = clamp(tt.div(a), 0, 1).mul(2).sub(1).toVar();
  // A squashed bead's side is nearly flat, and turns away quickly at its edges.
  const sideSin = c.mul(c.mul(c).mul(0.72).add(0.28)).mul(S.bulge).mul(rnd.mul(0.16).add(0.92)).add(rnd2.sub(0.5).mul(0.05).mul(S.wobble)).add(swell.x.mul(0.05).mul(S.wobble)).toVar();

  const treadShare = a.oneMinus();
  const round = clamp(nxy.mul(0.30), 0.02, 0.3);
  const onTread = smoothstep(a.sub(round), a.add(round), tt).mul(smoothstep(0.0, 0.10, treadShare)).toVar();
  const elev = mix(sideSin, float(1), onTread).clamp(-1, 1).toVar();
  const nSide = out.mul(sqrt(elev.mul(elev).oneMinus().max(0))).add(vec3(0, 0, up.mul(elev))).toVar();

  // Lines on the tread: perimeters first, then 45-degree infill.
  const run = S.layer.mul(abs(nz)).div(nxy).min(1e4);
  const inward = clamp(tt.sub(a).div(max(treadShare, 1e-3)), 0, 1).mul(run).div(S.line).toVar();
  const periC = fract(inward).mul(2).sub(1);
  const periN = out.mul(periC.negate().mul(S.topBulge).mul(smoothstep(0.7, 1.6, run.div(S.line))));

  const parity = fract(layer.mul(0.5)).mul(4).sub(1);  // -1 or 1: infill turns 90 degrees each layer
  const flatParity = select(abs(nz).greaterThan(0.9995), sign(hash(floor(p.z.div(S.layer).add(0.5)).add(seed.mul(13))).sub(0.5)), parity);
  const dir = vec2(0.70710678, flatParity.mul(0.70710678)).toVar();
  const qRaw = dot(p.xy, dir).div(S.line).add(noise1(vec3(p.xy.mul(0.35), seed)).mul(0.10).mul(S.wobble)).toVar();
  const fillSpan = pixelSpan(qRaw).toVar();
  const q = qRaw.add(pixelNoise(2).sub(0.5).mul(min(fillSpan, 6)).mul(settling)).toVar();
  const lineId = floor(q);
  const fillC = fract(q).mul(2).sub(1).toVar();
  const lineRnd = hash(lineId.add(seed.mul(331)).add(9000)).sub(0.5);
  const fillN = vec3(dir, 0).mul(fillC.mul(S.topBulge).add(lineRnd.mul(0.07).mul(S.wobble)).add(swell.y.mul(0.05).mul(S.wobble)));

  const useFill = smoothstep(3.6, 4.0, inward).max(smoothstep(0.998, 0.9995, abs(nz))).toVar();
  const lines = mix(periN, fillN, useFill);

  // The first layer copies the bed: fine texture, no lines standing out.
  const onBed = smoothstep(0.12, 0.05, p.z).mul(smoothstep(-0.97, -0.995, nz)).toVar();
  const fine = smoothstep(0.9, 0.3, pixelSpan(p.x.add(p.y).mul(6.1))).toVar();
  const bedN = vec3(0).toVar();
  T.If(onBed.greaterThan(0), () => { bedN.assign(noise3(p.mul(2.6)).mul(vec3(0.12, 0.12, 0)).add(noise3(p.mul(6.1)).mul(vec3(0.10, 0.10, 0)).mul(fine))); });
  const treadTilt = mix(lines, bedN, onBed).mul(onTread.max(useFill));

  // Seam: where every layer starts and ends, a small scar up one side.
  const toSeam = p.xy.sub(seam.xy).toVar();
  const sx = dot(toSeam, along.xy).add(rnd2.sub(0.5).mul(0.35)).div(0.30).toVar();
  const nearSeam = smoothstep(1.2, 0.0, abs(sx)).mul(smoothstep(3.0, 1.0, length(toSeam))).mul(seam.z).toVar();
  const seamTilt = along.mul(sx.mul(nearSeam).mul(rnd.mul(0.6).add(0.35)));

  const sideShare = onTread.oneMinus().mul(useFill.oneMinus()).toVar();
  const sideWobble = along.mul(ripple.mul(0.012).add(swell.z.mul(0.022)).mul(S.wobble)).mul(sideShare);

  const result = nSide.add(treadTilt).add(sideWobble).add(seamTilt.mul(sideShare));

  // The groove between two beads gets less light than the crest.
  const sideCav = smoothstep(0.62, 1.0, abs(c)).mul(sideShare);
  const fillCav = smoothstep(0.75, 1.0, abs(fillC)).mul(useFill).mul(onBed.oneMinus()).mul(0.5);
  const cavity = sideCav.max(fillCav);

  // What's too fine to draw while moving: use the average normal, and count the lost relief as roughness.
  const drawn = mix(patternShare(span), patternShare(fillSpan), useFill).toVar();
  const relief = mix(a.mul(a.oneMinus()).mul(0.7).add(a.mul(S.bulge).mul(S.bulge).mul(0.13)), S.topBulge.mul(S.topBulge).mul(0.33), useFill);
  const lost = floor(relief.mul(drawn.oneMinus()).clamp(0, 0.98).mul(64));
  return vec4(normalize(mix(n, normalize(result), drawn)), mix(float(0.14), cavity, drawn).min(0.99).add(lost.mul(2)));
});

/** The printer's own two colors, and any others the table names. */
export const MAX_COLORS = 4;

/** Packs what a printed part's vertices carry: seed 0..1, seam strength 0..1, color slot, seam place in mm. */
export function printedData(seed: number, strength: number, slot: number, seamX: number, seamY: number): PartData {
  const q = (v: number) => Math.min(1023, Math.max(0, Math.round((v + 102.4) / 0.2)));
  return { a: Math.round(seed * 1023) + slot * 1024 + Math.round(strength * 15) * 4096, b: q(seamX) * 1024 + q(seamY) };
}

/** Printed plastic, for every printed part. Its numbers come from `describeEdges` and `printedData`. */
export function printedMaterial(colors: THREE.Color[]) {
  const m = new THREE.MeshPhysicalNodeMaterial();
  m.name = 'printed';
  m.ior = 1.53;
  const slots = colors.map((c) => uniform(c));

  const a = floor(uv(1).y.add(0.5)).toVar(), b = floor(T.attribute('color', 'vec4').w.add(0.5)).toVar();
  const strength = floor(a.div(4096)).toVar(), rest = a.sub(strength.mul(4096)).toVar();
  const slot = floor(rest.div(1024)).toVar();
  const seed = rest.sub(slot.mul(1024)).div(1023).toVar();
  const sx = floor(b.div(1024)).toVar();
  const seam = vec3(vec2(sx, b.sub(sx.mul(1024))).mul(0.2).sub(102.4), strength.div(15));

  let plastic: any = slots[0];
  for (let i = 1; i < slots.length; i++) plastic = mix(plastic, slots[i], T.step(i - 0.5, slot));

  const p = positionGeometry.mul(1000);
  const surf = beadSurface(p, normalGeometry, seed, seam).toVar();
  const lost = floor(surf.w.div(2)).toVar();
  const cavity = surf.w.sub(lost.mul(2)).toVar();
  const layerTone = hash(floor(p.z.div(printSettings.layer)).add(seed.mul(977)).add(777)).sub(0.5);
  const cloud = noise1(p.mul(0.09).add(seed.mul(50)));

  m.normalNode = localToViewNormal(normalize(surf.xyz.add(edgeLean(edgeRadius.printed))));
  m.colorNode = vec4(plastic.mul(cavity.mul(0.55).oneMinus()).mul(layerTone.mul(0.03).add(cloud.mul(0.05)).add(1)), 1);
  const gloss = clamp(float(0.33).add(layerTone.mul(0.03)).add(cloud.mul(0.04)), 0.12, 1).toVar();
  m.roughnessNode = sqrt(sqrt(gloss.mul(gloss).mul(gloss).mul(gloss).add(lost.div(64)))).min(0.72);
  m.specularIntensityNode = cavity.mul(0.85).oneMinus();   // no reflections from down in a groove
  m.userData.slots = slots;
  return m;
}

export { frameSeed, isPathTraced };
