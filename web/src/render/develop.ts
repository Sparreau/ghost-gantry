// The last step for both the live view and photo mode, so the two match: glow from bright spots,
// exposure, a film-like tone curve and a trace of vignette and grain.
import * as THREE from 'three/webgpu';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { T } from '../tsl';
import { frameSeed } from '../materials/noise';

const { Fn, uniform, vec3, vec4, uv, dot, mix, clamp, pow, length, fract, sin, screenCoordinate, float } = T;

/** Set once at start: draws anything that belongs on top of the finished picture. */
export const overlay: { live: ((picture: any) => any) | null } = { live: null };

export const look = {
  exposure: uniform(1.16),
  contrast: uniform(1.14),
  saturation: uniform(1.0),
  bloom: uniform(0.045),
  vignette: uniform(0.16),
  grain: uniform(0.004),
};

/**
 * A film-like curve that keeps colors honest: straight through the middle, a soft shoulder that
 * only lets a color fade to white once it's really overexposed, and a little contrast on top.
 */
const tone = Fn(([color]: any[]) => {
  const x = color.mul(look.exposure).max(0).toVar();
  const l = dot(x, vec3(0.2126, 0.7152, 0.0722)).toVar();
  // Contrast works on brightness alone, so deep reds stay deep instead of shifting.
  const mid = float(0.18);
  const lc = mid.mul(pow(l.div(mid).max(1e-5), look.contrast)).toVar();
  x.mulAssign(lc.div(l.max(1e-5)));
  x.assign(mix(vec3(lc), x, look.saturation).max(0));
  const peak = T.max(x.x, x.y, x.z).toVar();
  const start = float(0.55), room = float(1).sub(start);
  const over = peak.sub(start).max(0).toVar();
  const squeezed = start.add(room.mul(float(1).sub(T.exp(over.div(room).negate())))).toVar();
  const newPeak = T.select(peak.lessThan(start), peak, squeezed).toVar();
  const kept = x.mul(newPeak.div(peak.max(1e-5))).toVar();
  const fade = float(1).sub(float(1).div(over.mul(0.28).add(1)));
  return mix(kept, vec3(newPeak), fade).clamp(0, 1);
});

/** `hdr` is a texture node holding linear light. */
export function develop(hdr: any, withOverlay = false) {
  const glow = bloom(hdr, 1, 0.55, 1.0);
  const picture = Fn(() => {
    const at = uv().sub(0.5);
    const lens = float(1).sub(dot(at, at).mul(2).mul(look.vignette));
    const light = hdr.rgb.add((glow as any).rgb.mul(look.bloom)).mul(lens);
    const c = tone(light).toVar();
    const n = fract(sin(dot(screenCoordinate.xy.add(frameSeed.mod(61).mul(3.7)), T.vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
    const l = clamp(length(c), 0, 1);
    return vec4(c.add(n.mul(look.grain).mul(float(1).sub(l.mul(0.6)))).max(0), 1);
  })();
  return withOverlay && overlay.live ? overlay.live(picture) : picture;
}

export function outputSettings(renderer: THREE.WebGPURenderer) {
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
}
