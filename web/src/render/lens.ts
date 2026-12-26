// Lens blur for the moving picture. Every sample counts only as far as its own blur reaches, so a
// sharp edge never glows into the soft background behind it. (Still pictures don't use this: they
// average frames from many points on the lens, which is exact.)
import { T } from '../tsl';

const { Fn, float, vec2, vec4, Loop, abs, max, min, mix, smoothstep, sqrt, sin, cos, rtt, uv } = T;

/** Largest blur radius, in full-size pixels. */
const MOST = 24;
const GOLDEN = 2.399963229728653;

/**
 * `sharp` is a texture of the picture; `blur` gives each pixel's blur radius in pixels, below zero
 * in front of what's in focus and above zero behind it. `taps` sets quality and cost.
 */
export function lensBlur(sharp: any, blur: any, taps: number) {
  const full = rtt(vec4(sharp.rgb.min(24), blur.clamp(-MOST, MOST)), null, null, { depthBuffer: false });

  // Half size. A texel that straddles a sharp edge takes the soft side's color, since the sharp
  // side is drawn from the full-size picture anyway.
  const half = rtt(Fn(() => {
    const px = vec2(1).div(vec2(T.textureSize(full, 0)));
    const sum = vec4(0).toVar(), weight = float(0).toVar();
    for (const [x, y] of [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]]) {
      const s = full.sample(uv().add(px.mul(vec2(x, y)))).toVar();
      const w = min(abs(s.a).mul(0.5), 1).add(0.002);
      sum.addAssign(s.mul(w)); weight.addAssign(w);
    }
    return sum.div(weight);
  })(), null, null, { depthBuffer: false, resolutionScale: 0.5 });

  const wide = rtt(Fn(() => {
    const px = vec2(1).div(vec2(T.textureSize(half, 0))).toVar();
    const middle = half.sample(uv()).toVar();
    const own = abs(middle.a).toVar();
    const sum = middle.rgb.toVar(), total = float(1).toVar(), front = float(0).toVar();
    Loop({ start: 1, end: taps, type: 'int', condition: '<' }, ({ i }: any) => {
      const r = sqrt(float(i).div(taps)).mul(MOST / 2).toVar();
      const a = float(i).mul(GOLDEN);
      const s = half.sample(uv().add(vec2(cos(a), sin(a)).mul(r).mul(px))).toVar();
      // Something behind this pixel can't spread over it further than this pixel is blurred itself.
      const reach = T.select(s.a.greaterThan(middle.a), min(abs(s.a), own.mul(2)), abs(s.a)).mul(0.5).toVar();
      const m = smoothstep(r.sub(1), r.add(1), reach).toVar();
      sum.addAssign(mix(sum.div(total), s.rgb, m)); total.addAssign(1);
      front.addAssign(m.mul(smoothstep(-1, -3, s.a)));
    });
    return vec4(sum.div(total), front.div(taps).mul(2).min(1));
  })(), null, null, { depthBuffer: false, resolutionScale: 0.5 });

  return Fn(() => {
    const s = full.sample(uv()).toVar();
    // A small tent smooths the step up from half size.
    const px = vec2(1).div(vec2(T.textureSize(wide, 0)));
    const soft = wide.sample(uv().add(px.mul(vec2(0.5, 0.5)))).add(wide.sample(uv().add(px.mul(vec2(-0.5, 0.5)))))
      .add(wide.sample(uv().add(px.mul(vec2(0.5, -0.5))))).add(wide.sample(uv().add(px.mul(vec2(-0.5, -0.5))))).mul(0.25).toVar();
    const share = max(smoothstep(0.6, 2.2, abs(s.a)), soft.a);
    return vec4(mix(s.rgb, soft.rgb, share), 1);
  })();
}
