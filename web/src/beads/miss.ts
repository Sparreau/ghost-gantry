// Colors for "how far is this from where it should be": blue for too little plastic, orange for too
// much, pale for right. Blue and orange look different to every kind of color blindness, and both
// get darker the further off they are. The shader and the legend both take them from here.

type Rgb = [number, number, number];

export const MISS = {
  right: [0.9, 0.9, 0.87] as Rgb,
  /** Just outside the tolerance, and from `full` on. */
  little: [[0.47, 0.72, 0.93], [0.03, 0.24, 0.62]] as [Rgb, Rgb],
  much: [[0.98, 0.71, 0.38], [0.72, 0.2, 0.02]] as [Rgb, Rgb],
  /** Not compared: inner walls, filling, support, other objects. */
  none: [0.29, 0.31, 0.34] as Rgb,
};

/** What the comparison writes for a bead that isn't compared. */
export const UNMARKED = -32768;

/** The color for a miss, as CSS. `null` is "not compared". */
export function missColor(mm: number | null, tolerance: number, full: number): string {
  const pick = (): Rgb => {
    if (mm === null) return MISS.none;
    const far = Math.abs(mm);
    if (far <= tolerance) return MISS.right;
    const [a, b] = mm < 0 ? MISS.little : MISS.much;
    const t = Math.min((far - tolerance) / Math.max(full - tolerance, 1e-6), 1);
    return [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as Rgb;
  };
  return `rgb(${pick().map((x) => Math.round(x * 255)).join(' ')})`;
}

const wgsl = (c: Rgb) => `vec3f(${c.map((x) => x.toFixed(4)).join(', ')})`;

/** The same, for the shader: miss, tolerance and full color in mm; linear RGB out. */
export const MISS_WGSL = /* wgsl */ `
fn missColor(mm: f32, tolerance: f32, full: f32, aa: f32) -> vec3f {
  let t = saturate((abs(mm) - tolerance) / max(full - tolerance, 1e-6));
  let off = select(mix(${wgsl(MISS.much[0])}, ${wgsl(MISS.much[1])}, t),
    mix(${wgsl(MISS.little[0])}, ${wgsl(MISS.little[1])}, t), mm < 0.0);
  let c = mix(${wgsl(MISS.right)}, off, smoothstep(tolerance - aa, tolerance + aa, abs(mm)));
  return pow(c, vec3f(2.2));
}
const NOT_COMPARED = vec3f(${MISS.none.map((x) => (x ** 2.2).toFixed(4)).join(', ')});
`;
