import * as THREE from 'three/webgpu';
import { T } from '../tsl.ts';

// Counts frames, so random patterns change every frame and average out over time.
export const frameSeed: any = T.uniform(0);

/** 1 while still frames are being averaged, 0 while the picture moves. */
export const settling: any = T.uniform(0);

// The path tracer builds these same node graphs without a screen: no pixel position and no
// derivatives. It fires many rays per pixel, so it needs neither.
export const isPathTraced = (builder: any) => builder.materialGraphs !== undefined;

/** Steps through 0..1 that never line up with each other, one for each use. */
const STEPS = [0.6180339887, 0.7548776662, 0.5698402910, 0.8191725134, 0.6710436067, 0.5497004779];

/**
 * A per-pixel number from 0 to 1 that changes every frame and covers the range evenly over time, so
 * averaging frames settles fast. `use` keeps different uses apart. A constant 0.5 in the path tracer.
 */
export const pixelNoise = (use: number) => T.Fn((_: any, builder: any) => {
  if (isPathTraced(builder)) return T.float(0.5);
  const p = T.floor(T.screenCoordinate.xy).add(T.vec2(use * 47, use * 17));
  const start = T.fract(T.float(52.9829189).mul(T.fract(T.dot(p, T.vec2(0.06711056, 0.00583715)))));
  return T.fract(start.add(frameSeed.mul(STEPS[use % STEPS.length])));
})();

/**
 * Smooth random unevenness, about -1 to 1 and evenly spread around 0: Perlin's gradient noise, three
 * independent numbers at once. It's three.js's `mx_noise_vec3` with a shorter hash (pcg3d, Jarzynski
 * and Olano 2020). Photo mode's shaders took five times as long to build with the other one.
 */
export const noise3: any = T.wgslFn(`
fn dwNoise3( p: vec3<f32> ) -> vec3<f32> {
  let base = floor( p );
  let f = p - base;
  let w = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
  let cell = bitcast<vec3<u32>>( vec3<i32>( base ) );
  var sum = vec3<f32>( 0.0 );
  for ( var i = 0u; i < 8u; i ++ ) {
    let c = vec3<u32>( i & 1u, ( i >> 1u ) & 1u, i >> 2u );
    let d = f - vec3<f32>( c );
    var h = ( cell + c ) * 1664525u + 1013904223u;
    h.x += h.y * h.z; h.y += h.z * h.x; h.z += h.x * h.y;
    h ^= h >> vec3<u32>( 16u );
    h.x += h.y * h.z; h.y += h.z * h.x; h.z += h.x * h.y;
    let g = h >> vec3<u32>( 28u );
    let u = select( vec3<f32>( d.y ), vec3<f32>( d.x ), g < vec3<u32>( 8u ) );
    let v = select( select( vec3<f32>( d.z ), vec3<f32>( d.x ), ( g == vec3<u32>( 12u ) ) | ( g == vec3<u32>( 14u ) ) ), vec3<f32>( d.y ), g < vec3<u32>( 4u ) );
    let k = mix( 1.0 - w, w, vec3<f32>( c ) );
    sum += k.x * k.y * k.z * ( select( u, - u, ( g & vec3<u32>( 1u ) ) != vec3<u32>( 0u ) ) + select( v, - v, ( g & vec3<u32>( 2u ) ) != vec3<u32>( 0u ) ) );
  }
  return sum * 0.982;
}`);
/** One of those numbers. */
export const noise1 = (p: any) => noise3(p).x;

/** How much a value changes across one pixel. Zero in the path tracer. */
export const pixelSpan = T.Fn(([value]: any, builder: any) => {
  if (isPathTraced(builder)) return T.float(0);
  return T.length(T.vec2(T.dFdx(value), T.dFdy(value)));
});

/**
 * How much of a repeating pattern to draw, 0 to 1. While the picture moves, a pattern about a pixel
 * wide would shimmer, so it fades into the gloss it averages to; averaging frames shows all of it.
 */
export const patternShare = (span: any) => T.max(T.smoothstep(0.62, 0.22, span), settling);

/** In a batch, the matrix of the part this pixel belongs to. */
const partMatrix = (builder: any) => {
  const t = T.textureLoad(builder.object._matricesTexture).onObjectUpdate(({ object }: any) => object._matricesTexture);
  const size = T.int(T.textureSize(T.textureLoad(builder.object._matricesTexture), 0).x);
  const j = T.int(T.batchIndirectIndex).mul(4), x = j.mod(size), y = j.div(size);
  return [0, 1, 2, 3].map((k) => t.load(T.ivec2(x.add(k), y)));
};

/** The three directions a copy in an instanced mesh was turned to, such as a cable chain's links. */
const copyAxes = (builder: any) => {
  const { instanceMatrix, count } = builder.object;
  const m = T.buffer(instanceMatrix.array, 'mat4', Math.max(count, instanceMatrix.count)).element(T.instanceIndex);
  return [0, 1, 2].map((k) => T.varying(m.mul(T.vec4(k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0, 0)).xyz));
};

/** Turns a normal in the part's own space into the view-space normal three.js expects. */
export const localToViewNormal = (n: any) => T.Fn((_: any, builder: any) => {
  const { object } = builder;
  if (!object?.isBatchedMesh && !(object?.isInstancedMesh && !isPathTraced(builder))) return T.cameraViewMatrix.mul(T.vec4(T.modelNormalMatrix.mul(n), 0)).xyz.normalize();
  const [a, b, c] = object.isBatchedMesh ? partMatrix(builder).map((q) => q.xyz) : copyAxes(builder), v = n.toVar();
  return T.cameraViewMatrix.mul(T.modelWorldMatrix.mul(T.vec4(a.mul(v.x).add(b.mul(v.y)).add(c.mul(v.z)), 0))).xyz.normalize();
})();

/** Where a part that is drawn by itself stands in the resting model, so its patterns stay put as it moves. */
const restingPlace = T.uniform(new THREE.Vector3()).onObjectUpdate(({ object }: any, self: any) => { self.value.copy(object.userData.place ?? object.position); });

/** Where the part is, which tells apart copies that share one shape. */
export const partPosition = T.Fn((_: any, builder: any) => (builder.object?.isBatchedMesh ? partMatrix(builder)[3].xyz : isPathTraced(builder) ? T.modelPosition : restingPlace))();
