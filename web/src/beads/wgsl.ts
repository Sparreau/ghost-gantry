// Shaders for the bead renderer. Units are millimeters in printer axes ("bead space").
// Depth is reversed (1 near, 0 far) everywhere, including the shadow map.

import { MISS_WGSL, UNMARKED } from './miss.ts';

export const COMMON = /* wgsl */ `
struct View {
  vp: mat4x4f,
  inv: mat4x4f,
  normal: mat3x3f,       // bead space to the camera's view space
  eye: vec4f,            // w = 1: position of the eye. w = 0: direction toward the viewer
  size: vec2f,           // target size in pixels
  pxPerMm: f32,          // pixels per mm, at 1 mm distance (perspective) or anywhere (flat)
  near: f32,
  first: u32,            // beads drawn: first <= i < end
  end: u32,
  frame: u32,
  hizMips: u32,
  hizSize: vec2f,
  nearPx: f32,           // bead height on screen, in pixels, above which full detail is used
  midPx: f32,
  binBase: vec4u,
  binCap: vec4u,
  place: vec4f,          // a print that came loose: cosine and sine of its turn, then its shift
  looseFrom: u32,        // its first bead
}
// Depth units (the scene's, often meters) in a tenth of a thousandth of a millimeter.
fn hair() -> f32 { return 0.0001 * length(vec3f(view.vp[0].w, view.vp[1].w, view.vp[2].w)); }
struct Bead { a: vec3f, b: vec3f, w: f32, h: f32, temp: f32, tool: u32, kind: u32 }

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> beads: array<vec4u>;

// Beads from looseFrom on are kept as they were laid, and drawn where the print is now.
fn moved(p: vec3f) -> vec3f {
  let m = view.place;
  return vec3f(m.x * p.x - m.y * p.y + m.z, m.y * p.x + m.x * p.y + m.w, p.z);
}
fn asLaid(p: vec3f) -> vec3f {
  let m = view.place;
  let q = p.xy - m.zw;
  return vec3f(m.x * q.x + m.y * q.y, m.x * q.y - m.y * q.x, p.z);
}

fn loadBead(i: u32) -> Bead {
  let p = beads[i * 2u];
  let q = beads[i * 2u + 1u];
  var o: Bead;
  o.a = bitcast<vec3f>(p.xyz);
  o.b = vec3f(bitcast<f32>(p.w), bitcast<vec2f>(q.xy));
  if (i >= view.looseFrom) { o.a = moved(o.a); o.b = moved(o.b); }
  o.w = max(f32(q.z & 0xffffu) * 0.001, 0.01);     // never 0: later code divides by them
  o.h = max(f32(q.z >> 16u) * 0.001, 0.01);
  o.temp = f32(q.w & 0xffffu) * 0.1;
  o.tool = (q.w >> 16u) & 0xffu;
  o.kind = q.w >> 24u;
  return o;
}

// Cross-section: flat top and bottom, elliptical sides. Molten plastic squashes into the layer
// below, so the sides are flatter than the half circles slicers assume.
const SIDE = 0.72;
fn sideRadius(w: f32, h: f32) -> f32 { return min(h * 0.5 * SIDE, w * 0.5); }

// A bead with no length, plastic pushed out standing still, is a round dot: any direction will do.
const DOT = 0.002;
fn isDot(b: Bead) -> bool { return distance(b.a.xy, b.b.xy) < DOT; }
fn dir2(b: Bead) -> vec2f {
  let d = b.b.xy - b.a.xy;
  let l = length(d);
  if (l < DOT) { return vec2f(1, 0); }
  return d / l;
}

// Tools are 0 to 15. Above them are mixes, plastic that is part old color and part new: it's one
// strand with its neighbors, whatever their numbers.
const MIXES = 16u;
fn sameStrand(a: Bead, b: Bead) -> bool { return a.tool == b.tool || max(a.tool, b.tool) >= MIXES; }

struct Joint { smooth_: bool, touch: bool, side: vec2f, w: f32 }
// The end shared by bead "me" and its neighbor "other". Up to 60 degrees of turn becomes a miter;
// anything sharper gets a round end on both beads, as a round nozzle leaves.
fn joint(me: Bead, my: vec2f, other: Bead, atStart: bool) -> Joint {
  var j: Joint;
  j.side = vec2f(-my.y, my.x);
  j.w = me.w;
  j.smooth_ = false;
  let gap = select(other.a - me.b, other.b - me.a, atStart);
  j.touch = dot(gap, gap) <= 4e-4 && sameStrand(me, other);
  if (!j.touch || isDot(me) || isDot(other)) { return j; }
  let od = dir2(other);
  if (dot(od, my) < 0.5) { return j; }
  let m = normalize(j.side + vec2f(-od.y, od.x));
  j.side = m / dot(m, j.side);
  // The longer bead has the say, so a short wide one at a corner doesn't fatten a whole straight.
  let mine = distance(me.a.xy, me.b.xy);
  let its = distance(other.a.xy, other.b.xy);
  j.w = (me.w * mine + other.w * its) / (mine + its);
  j.smooth_ = true;
  return j;
}

fn pixelsPerMm(p: vec3f) -> f32 {
  return view.pxPerMm / select(1.0, max(distance(p, view.eye.xyz), 0.01), view.eye.w > 0.5);
}
`;

// Bins, from cheap to detailed. The mesh for a batch of beads lives in one small index buffer;
// the vertex shader builds each point from the bead list.
export const RASTER = /* wgsl */ `
${COMMON}
@group(1) @binding(0) var<storage, read> list: array<u32>;

override BATCH: u32 = 128u;
override VERTS: u32 = 7u;      // per bead
override PROFILE: u32 = 8u;    // points around a tube
override CAP: u32 = 0u;        // extra rings per end
override BIN: u32 = 0u;
override ALL: bool = false;    // draw every bead in the range, without a list

struct Out { @builtin(position) pos: vec4f, @location(0) @interpolate(flat, either) id: u32 }

fn pick(vi: u32, ii: u32) -> u32 {
  let slot = ii * BATCH + vi / VERTS;
  if (ALL) { return view.first + slot; }
  return list[view.binBase[BIN] + slot];
}
// Beads that meet overlap at the same height, and would fight over each pixel. So a bead counts as
// up to 7 steps nearer than it is, by its number. Only the depth test sees it: nothing moves. A step
// is a tenth of a thousandth of a millimeter, and a millionth of the distance: just past rounding.
fn ranked(at: vec4f, id: u32) -> vec4f {
  if (view.eye.w < 0.5) { return at; }
  let step = f32(id & 7u) * (hair() / max(at.w, view.near) + 1e-6);
  return vec4f(at.xy, at.z * (1.0 + step), at.w);
}
fn nowhere() -> Out { return Out(vec4f(0, 0, -1, 1), 0u); }

// Only the three faces of a box that point at the viewer: 7 points, 6 triangles.
const CORNER = array<vec3f, 7>(
  vec3f(1, 1, 1), vec3f(1, 1, -1), vec3f(1, -1, -1), vec3f(1, -1, 1),
  vec3f(-1, -1, 1), vec3f(-1, 1, 1), vec3f(-1, 1, -1));

@vertex fn box(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let id = pick(vi, ii);
  if (id < view.first || id >= view.end) { return nowhere(); }
  let b = loadBead(id);
  let d = dir2(b);
  let s = vec2f(-d.y, d.x);
  var half_ = vec3f(distance(b.a.xy, b.b.xy) * 0.5 + b.w * 0.3, b.w * 0.5, b.h * 0.5);
  if (isDot(b)) { half_ = vec3f(b.w * 0.443, b.w * 0.443, half_.z); }   // a square as big as the dot
  let mid = (b.a + b.b) * 0.5 - vec3f(0, 0, half_.z);
  let to = select(view.eye.xyz, view.eye.xyz - mid, view.eye.w > 0.5);
  let facing = select(vec3f(-1), vec3f(1), vec3f(dot(to.xy, d), dot(to.xy, s), to.z) > vec3f(0));
  let c = CORNER[vi % VERTS] * facing * half_;
  let slope = (b.b.z - b.a.z) * c.x / max(half_.x * 2.0, 1e-3);
  return Out(ranked(view.vp * vec4f(mid + vec3f(d * c.x + s * c.y, c.z + slope), 1), id), id + 1u);
}

@vertex fn tube(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let id = pick(vi, ii);
  if (id < view.first || id >= view.end) { return nowhere(); }
  let b = loadBead(id);
  let d = dir2(b);
  let v = vi % VERTS;
  let ring = v / PROFILE;
  let k = v % PROFILE;

  let atStart = ring <= CAP;
  var j: Joint;
  j.side = vec2f(-d.y, d.x);
  j.w = b.w;
  if (atStart && id > view.first) { j = joint(b, d, loadBead(id - 1u), true); }
  if (!atStart && id + 1u < view.end) { j = joint(b, d, loadBead(id + 1u), false); }

  let half_ = PROFILE / 2u;
  let plus = k < half_;
  let step = select(k - half_, k, plus);
  let sweep = f32(step) / f32(half_ - 1u) * 3.14159265 - 1.57079633;
  let th = select(sweep, -sweep, plus);
  let rx = sideRadius(j.w, b.h);
  let reach = j.w * 0.5 - rx + rx * cos(th);
  let y = b.h * 0.5 * (sin(th) - 1.0);

  var turn = 0.0;                       // 0 at the end of the bead, 1 at the tip of a round end
  if (CAP > 0u && !j.smooth_) {
    turn = f32(select(ring - CAP - 1u, CAP - ring, atStart)) / f32(CAP);
  }
  let a = turn * 1.57079633;
  let out = select(d, -d, atStart);
  let end = select(b.b, b.a, atStart);
  let sgn = select(-1.0, 1.0, plus);
  let xy = end.xy + reach * (cos(a) * sgn * j.side + sin(a) * out);
  return Out(ranked(view.vp * vec4f(xy, end.z + y, 1), id), id + 1u);
}

@fragment fn ident(in: Out) -> @location(0) u32 { return in.id; }
`;

export const CULL = /* wgsl */ `
${COMMON}
struct Counters { clusters: atomic<u32>, a: u32, b: u32, c: u32,
  fresh: array<atomic<u32>, 4>, next: array<atomic<u32>, 4> }
struct Cluster { lo: vec4f, hi: vec4f }

@group(1) @binding(0) var<storage, read> clusters: array<Cluster>;
@group(1) @binding(1) var<storage, read_write> stamps: array<u32>;
@group(1) @binding(2) var<storage, read_write> work: array<u32>;
@group(1) @binding(3) var<storage, read_write> counters: Counters;
@group(1) @binding(4) var<storage, read_write> fresh: array<u32>;
@group(1) @binding(5) var<storage, read_write> next: array<u32>;
@group(1) @binding(6) var hiz: texture_2d<f32>;

struct Box { lo: vec2f, hi: vec2f, z: f32, front: bool, crosses: bool }

fn grow(b: ptr<function, Box>, p: vec3f) {
  let c = view.vp * vec4f(p, 1);
  if (c.w <= view.near * 1.001 && view.eye.w > 0.5) { (*b).crosses = true; return; }
  (*b).front = true;
  let n = c.xyz / c.w;
  (*b).lo = min((*b).lo, n.xy);
  (*b).hi = max((*b).hi, n.xy);
  (*b).z = max((*b).z, n.z);
}

// True if any part may be seen: inside the picture and not behind what's already drawn.
// The depth test looks at up to grid x grid squares of the picture under the box.
fn seen(b: Box, tiny: bool, grid: i32) -> bool {
  if (!b.front) { return false; }       // all of it is behind the eye
  if (b.crosses) { return true; }
  if (any(b.lo > vec2f(1)) || any(b.hi < vec2f(-1))) { return false; }
  let lo = vec2f(b.lo.x, -b.hi.y) * 0.5 + 0.5;
  let hi = vec2f(b.hi.x, -b.lo.y) * 0.5 + 0.5;
  // Falls between pixel centers, so it would draw nothing.
  if (tiny && any(round(lo * view.size) == round(hi * view.size))) { return false; }
  // As near as ranked() may have put it.
  let z = b.z * (1.0 + 7.0 * (hair() * b.z / view.near + 1e-6));
  let a = clamp(lo, vec2f(0), vec2f(1)) * view.hizSize;
  let c = clamp(hi, vec2f(0), vec2f(1)) * view.hizSize;
  let span = max(c.x - a.x, c.y - a.y);
  let level = min(u32(max(ceil(log2(max(span / f32(grid - 1), 1.0))), 0.0)), view.hizMips - 1u);
  let last = max(vec2i(view.hizSize) >> vec2u(level), vec2i(1)) - 1;
  let t0 = min(vec2i(a) >> vec2u(level), last);
  let t1 = min(vec2i(c) >> vec2u(level), last);
  for (var y = t0.y; y <= t1.y; y++) {
    for (var x = t0.x; x <= t1.x; x++) {
      if (z >= textureLoad(hiz, vec2i(x, y), level).x) { return true; }
    }
  }
  return false;
}

const CORNERS = array<vec3f, 8>(vec3f(0, 0, 0), vec3f(1, 0, 0), vec3f(0, 1, 0), vec3f(1, 1, 0),
  vec3f(0, 0, 1), vec3f(1, 0, 1), vec3f(0, 1, 1), vec3f(1, 1, 1));

@compute @workgroup_size(64) fn cullClusters(@builtin(global_invocation_id) g: vec3u) {
  let c = view.first / 16u + g.x;
  if (c * 16u >= view.end) { return; }
  let k = clusters[c];
  var b = Box(vec2f(1e9), vec2f(-1e9), 0.0, false, false);
  // The group the loose print starts in is in both places.
  let still = c * 16u < view.looseFrom;
  let loose = c * 16u + 16u > view.looseFrom;
  for (var i = 0u; i < 8u; i++) {
    let p = mix(k.lo.xyz, k.hi.xyz, CORNERS[i]);
    if (still) { grow(&b, p); }
    if (loose) { grow(&b, moved(p)); }
  }
  if (!seen(b, false, 12)) { return; }
  work[atomicAdd(&counters.clusters, 1u)] = c;
}

fn binOf(i: u32, b: Bead) -> u32 {
  let px = b.h * pixelsPerMm((b.a + b.b) * 0.5);
  // A long bead can start near the eye while its middle is far away.
  let pxEnds = b.h * max(pixelsPerMm(b.a), pixelsPerMm(b.b));
  if (max(px, pxEnds) > view.nearPx) { return 3u; }
  if (max(px, pxEnds) < view.midPx) { return 0u; }
  let d = dir2(b);
  if (i == view.first || i + 1u >= view.end) { return 2u; }
  if (!joint(b, d, loadBead(i - 1u), true).smooth_) { return 2u; }
  if (!joint(b, d, loadBead(i + 1u), false).smooth_) { return 2u; }
  return 1u;
}

@compute @workgroup_size(64) fn cullBeads(
  @builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32
) {
  let w = (wg.y * 256u + wg.x) * 4u + li / 16u;
  if (w >= atomicLoad(&counters.clusters)) { return; }
  let i = work[w] * 16u + li % 16u;
  if (i < view.first || i >= view.end) { return; }
  let b = loadBead(i);
  // Bounds on screen from the two ends and how far the bead reaches around them, sideways, along
  // and down: two transforms, not the eight corners of a box.
  let d = dir2(b) * b.w * 0.5;
  let up = view.vp[2] * b.h * 0.5;
  let c0 = view.vp * vec4f(b.a, 1) - up;
  let c1 = view.vp * vec4f(b.b, 1) - up;
  let reach = abs(view.vp[0] * d.x + view.vp[1] * d.y) + abs(view.vp[1] * d.x - view.vp[0] * d.y) + abs(up);
  var x: Box;
  let w0 = c0.w - reach.w;
  let w1 = c1.w - reach.w;
  x.front = max(c0.w, c1.w) + reach.w > view.near;
  x.crosses = min(w0, w1) <= view.near * 1.001;
  let n0 = c0.xy / c0.w;
  let n1 = c1.xy / c1.w;
  let r0 = (reach.xy + abs(n0) * reach.w) / w0;
  let r1 = (reach.xy + abs(n1) * reach.w) / w1;
  x.lo = min(n0 - r0, n1 - r1);
  x.hi = max(n0 + r0, n1 + r1);
  x.z = view.near / min(w0, w1);
  if (!seen(x, true, 3)) { return; }
  let drawn = stamps[i] + 1u == view.frame;
  let bin = binOf(i, b);
  let n = atomicAdd(&counters.next[bin], 1u);
  if (n >= view.binCap[bin]) { return; }
  next[view.binBase[bin] + n] = i;
  stamps[i] = view.frame;
  if (!drawn) {
    let f = atomicAdd(&counters.fresh[bin], 1u);
    if (f < view.binCap[bin]) { fresh[view.binBase[bin] + f] = i; }
  }
}
`;

// Turns counts into indirect draw and dispatch sizes, and pads each list to a whole batch.
export const ARGS = /* wgsl */ `
${COMMON}
struct Counters { clusters: u32, a: u32, b: u32, c: u32, fresh: vec4u, next: vec4u }
@group(1) @binding(0) var<storage, read_write> counters: Counters;
@group(1) @binding(1) var<storage, read_write> args: array<u32>;
@group(1) @binding(2) var<storage, read_write> fresh: array<u32>;
@group(1) @binding(3) var<storage, read_write> next: array<u32>;
@group(1) @binding(4) var<storage, read_write> nextArgs: array<u32>;
override BATCH: u32 = 128u;
override I0: u32; override I1: u32; override I2: u32; override I3: u32;

@compute @workgroup_size(1) fn dispatchArgs() {
  args[0] = 256u;
  args[1] = (counters.clusters + 1023u) / 1024u;     // four groups of 16 beads to a workgroup
  args[2] = 1u;
}

@compute @workgroup_size(4) fn drawArgs(@builtin(local_invocation_index) bin: u32) {
  var perBead = array<u32, 4>(I0, I1, I2, I3);
  let f = min(counters.fresh[bin], view.binCap[bin]);
  let n = min(counters.next[bin], view.binCap[bin]);
  let o = 4u + bin * 5u;
  args[o] = perBead[bin] * BATCH;
  args[o + 1u] = (f + BATCH - 1u) / BATCH;
  args[o + 2u] = 0u; args[o + 3u] = 0u; args[o + 4u] = 0u;
  nextArgs[o] = perBead[bin] * BATCH;
  nextArgs[o + 1u] = (n + BATCH - 1u) / BATCH;
  nextArgs[o + 2u] = 0u; nextArgs[o + 3u] = 0u; nextArgs[o + 4u] = 0u;
  for (var i = f; i < min((f + BATCH - 1u) / BATCH * BATCH, view.binCap[bin]); i++) {
    fresh[view.binBase[bin] + i] = 0xffffffffu;
  }
  for (var i = n; i < min((n + BATCH - 1u) / BATCH * BATCH, view.binCap[bin]); i++) {
    next[view.binBase[bin] + i] = 0xffffffffu;
  }
}
`;

// The farthest depth in ever larger squares. The first level is a power of two, so every other
// level is exactly half of the one before it.
export const HIZ = /* wgsl */ `
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var out: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var up: texture_2d<f32>;

@compute @workgroup_size(8, 8) fn first(@builtin(global_invocation_id) g: vec3u) {
  let size = textureDimensions(out);
  if (any(g.xy >= size)) { return; }
  let src = vec2f(textureDimensions(depth));
  let k = src / vec2f(size);
  let a = vec2u(floor(vec2f(g.xy) * k));
  let b = min(vec2u(ceil(vec2f(g.xy + 1u) * k)), vec2u(src));
  var z = 1.0;
  for (var y = a.y; y < b.y; y++) {
    for (var x = a.x; x < b.x; x++) { z = min(z, textureLoad(depth, vec2u(x, y), 0)); }
  }
  textureStore(out, g.xy, vec4f(z));
}

@compute @workgroup_size(8, 8) fn down(@builtin(global_invocation_id) g: vec3u) {
  let size = textureDimensions(out);
  if (any(g.xy >= size)) { return; }
  let last = textureDimensions(up) - 1u;
  let p = g.xy * 2u;
  let z = min(
    min(textureLoad(up, min(p, last), 0).x, textureLoad(up, min(p + vec2u(1, 0), last), 0).x),
    min(textureLoad(up, min(p + vec2u(0, 1), last), 0).x, textureLoad(up, min(p + 1u, last), 0).x));
  textureStore(out, g.xy, vec4f(z));
}
`;

// One pass per pixel, after the visible bead of each pixel is known: exact normal, color, groove
// shading, shadow and light through thin walls. Its cost depends on the picture size only.
export const SURFACE = /* wgsl */ `
${COMMON}
struct Look {
  toLight: vec4f,             // xyz: bead space, w: tan of the light's half angle
  shadow: mat4x4f,            // bead space to shadow map (xy 0..1, z 0..1 reversed)
  shadowMm: vec4f,            // width, height and depth of the shadow map in mm; w: 1 if present
  tool: array<vec4f, 256>,    // rgb linear, a: how much light passes through (0..1)
  kind: array<vec4f, 16>,
  temp: vec4f,                // low, high; z: color mode (0 tool, 1 kind, 2 temperature, 3 miss)
  gloss: vec4f,               // roughness, surface grain, layer variation, picked bead + 1
  sky: mat4x4f,               // same as shadow, looking straight down
  skyMm: vec4f,
}
@group(1) @binding(0) var<uniform> look: Look;
@group(1) @binding(1) var ids: texture_2d<u32>;
@group(1) @binding(2) var depth: texture_depth_2d;
@group(1) @binding(3) var shadowMap: texture_depth_2d;
@group(1) @binding(4) var outNormal: texture_storage_2d<rgba16float, write>;
@group(1) @binding(5) var outColor: texture_storage_2d<rgba8unorm, write>;
@group(1) @binding(6) var outDepth: texture_storage_2d<rg32float, write>;
@group(1) @binding(7) var skyMap: texture_depth_2d;
// How far each bead is from where it should be: two thousandths-of-a-millimeter numbers, near its
// start and near its end. Shorter than the list of beads if nobody compared them.
@group(1) @binding(8) var<storage, read> marks: array<u32>;
${MISS_WGSL}
fn hash1(n: f32) -> f32 { return fract(sin(n * 12.9898) * 43758.547); }
fn hash3(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn noise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = p - i;
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash3(i), hash3(i + vec3f(1, 0, 0)), u.x),
        mix(hash3(i + vec3f(0, 1, 0)), hash3(i + vec3f(1, 1, 0)), u.x), u.y),
    mix(mix(hash3(i + vec3f(0, 0, 1)), hash3(i + vec3f(1, 0, 1)), u.x),
        mix(hash3(i + vec3f(0, 1, 1)), hash3(i + vec3f(1, 1, 1)), u.x), u.y), u.z);
}
fn oct(n: vec3f) -> vec2f {
  let p = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  return select(p, (1.0 - abs(p.yx)) * select(vec2f(-1), vec2f(1), p >= vec2f(0)), n.z < 0.0);
}
fn heat(t: f32) -> vec3f {
  let x = saturate(t);
  let stops = array<vec3f, 5>(vec3f(0.024, 0.05, 0.342), vec3f(0.014, 0.328, 0.462),
    vec3f(0.078, 0.445, 0.069), vec3f(0.871, 0.352, 0.014), vec3f(0.658, 0.021, 0.012));
  let i = min(u32(x * 4.0), 3u);
  return mix(stops[i], stops[i + 1u], x * 4.0 - f32(i));
}

const EDGE = 0.16;

struct Lit { shadow: f32, through: f32 }
fn lightAt(p: vec3f, n: vec3f, px: vec2f, footprint: f32) -> Lit {
  if (look.shadowMm.w < 0.5) { return Lit(1, 0); }
  let size = vec2f(textureDimensions(shadowMap));
  let texel = look.shadowMm.x / size.x;
  let facing = dot(n, look.toLight.xyz);
  // Step off the surface, so a bead doesn't shade itself through the map's coarse pixels.
  let q = p + n * texel * (1.0 + 1.5 * (1.0 - saturate(facing)));
  let c = (look.shadow * vec4f(q, 1)).xyz;
  if (any(c.xy <= vec2f(0)) || any(c.xy >= vec2f(1))) { return Lit(1, 0); }
  // A different pattern each frame, so the anti-aliasing smooths it over time.
  let ign = fract(52.9829189 * fract(dot(px + 5.588238 * f32(view.frame % 64u), vec2f(0.06711056, 0.00583715))));
  let spin = ign * 6.2831853;
  let depthMm = look.shadowMm.z;
  // The next layer up is closer than the map can resolve; the groove term below covers it.
  let skip = texel * 1.5 + 0.12;
  var blockers = 0.0;
  var blockMm = 0.0;
  let search = max(6.0 * look.toLight.w, texel * 1.5);
  for (var i = 0u; i < 8u; i++) {
    let r = sqrt((f32(i) + 0.5) / 8.0) * search;
    let a = f32(i) * 2.3999632 + spin;
    let z = textureLoad(shadowMap, vec2i((c.xy + r * vec2f(cos(a), sin(a)) / look.shadowMm.xy) * size), 0);
    let mm = (z - c.z) * depthMm;
    if (z > 0.0 && mm > skip) { blockers += 1.0; blockMm += mm; }
  }
  var o = Lit(1, 0);
  if (blockers > 0.0) {
    let mm = blockMm / blockers;
    let soft = clamp(mm * look.toLight.w, max(texel * 0.75, footprint * 0.5), 8.0);
    var hit = 0.0;
    for (var i = 0u; i < 12u; i++) {
      let r = sqrt((f32(i) + 0.5) / 12.0) * soft;
      let a = f32(i) * 2.3999632 + spin * 1.7;
      let z = textureLoad(shadowMap, vec2i((c.xy + r * vec2f(cos(a), sin(a)) / look.shadowMm.xy) * size), 0);
      if (z > 0.0 && (z - c.z) * depthMm > skip) { hit += 1.0; }
    }
    o.shadow = 1.0 - hit / 12.0;
    // Plastic between here and the lit side, for a wall seen against the light.
    if (facing < 0.25) { o.through = exp(-mm / 0.8) * saturate(0.6 - facing); }
  }
  return o;
}

// How much open sky a point sees, from a height map of the whole object.
fn skyAt(p: vec3f, n: vec3f, px: vec2f) -> f32 {
  if (look.skyMm.w < 0.5) { return 1.0; }
  let size = vec2f(textureDimensions(skyMap));
  let c = (look.sky * vec4f(p, 1)).xyz;
  let ign = fract(52.9829189 * fract(dot(px + 3.14 * f32(view.frame % 64u), vec2f(0.06711056, 0.00583715))));
  var open = 0.0;
  for (var i = 0u; i < 10u; i++) {
    let t = (f32(i) + 0.5) / 10.0;
    let r = t * t * 14.0 + 0.3;
    let a = f32(i) * 2.3999632 + ign * 6.2831853;
    let o = vec2f(cos(a), sin(a)) * r + n.xy * r * 0.6;
    let z = textureLoad(skyMap, vec2i(clamp((c.xy + o / look.skyMm.xy) * size, vec2f(0), size - 1.0)), 0);
    let up = (z - c.z) * look.skyMm.z;          // mm the object rises above this point there
    open += 1.0 - select(0.0, saturate((up - 0.15) / (length(o) + 0.3)), z > 0.0);
  }
  return open / 10.0;
}

fn pointAt(px: vec2i, z: f32) -> vec3f {
  let ndc = vec2f(1, -1) * ((vec2f(px) + 0.5) / view.size * 2.0 - 1.0);
  let h = view.inv * vec4f(ndc, z, 1);
  return h.xyz / h.w;
}
// The way the wall as a whole faces, over a few pixels: what layers too small to see add up to.
fn slopeAt(px: vec2i, z: f32, p: vec3f, fallback: vec3f) -> vec3f {
  var side: array<vec3f, 2>;
  for (var a = 0; a < 2; a++) {
    let o = select(vec2i(0, 3), vec2i(3, 0), a == 0);
    let last = vec2i(view.size) - 1;
    let q0 = clamp(px - o, vec2i(0), last);
    let q1 = clamp(px + o, vec2i(0), last);
    let z0 = textureLoad(depth, q0, 0);
    let z1 = textureLoad(depth, q1, 0);
    // Across an edge the depth jumps: use the side that belongs to this surface.
    let near0 = abs(z0 - z) < abs(z1 - z);
    let jump0 = abs(z0 - z) / z;
    let jump1 = abs(z1 - z) / z;
    if (max(jump0, jump1) < 0.004) { side[a] = pointAt(q1, z1) - pointAt(q0, z0); }
    else if (min(jump0, jump1) > 0.004) { return fallback; }
    else if (near0) { side[a] = p - pointAt(q0, z0); }
    else { side[a] = pointAt(q1, z1) - p; }
  }
  let n = cross(side[1], side[0]);
  let l = length(n);
  if (l < 1e-9) { return fallback; }
  return n / l;
}

// Color along a bead. Each number is one step of a color change, so it runs from halfway to the
// bead before, through this one's own in the middle, to halfway to the next.
fn strand(own: u32, before: u32, after_: u32, t: f32) -> vec4f {
  let mid = sqrt(look.tool[own]);
  if (before == own && after_ == own) { return look.tool[own]; }
  let other = sqrt(look.tool[select(after_, before, t < 0.5)]);
  let c = mix(mid, other, abs(t - 0.5));
  return c * c;
}

@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
  let px = g.xy;
  if (any(px >= vec2u(view.size))) { return; }
  let id = textureLoad(ids, px, 0).x;
  if (id == 0u) { textureStore(outDepth, px, vec4f(0)); return; }
  let z = textureLoad(depth, px, 0);
  let p = pointAt(vec2i(px), z);

  let i = id - 1u;
  let b = loadBead(i);
  let len = max(distance(b.a.xy, b.b.xy), 1e-4);
  let d = dir2(b);
  let s = vec2f(-d.y, d.x);
  let rel = p.xy - b.a.xy;
  let u = dot(rel, d);
  let v = dot(rel, s);
  var j0: Joint;
  var j1: Joint;
  j0.side = s; j1.side = s; j0.w = b.w; j1.w = b.w;
  var before = b.tool;
  var after_ = b.tool;
  var temps = vec2f(b.temp);          // of the beads it touches, before and after
  if (i > view.first) {
    let o = loadBead(i - 1u);
    j0 = joint(b, d, o, true);
    if (j0.touch) { before = o.tool; temps.x = o.temp; }
  }
  if (i + 1u < view.end) {
    let o = loadBead(i + 1u);
    j1 = joint(b, d, o, false);
    if (j1.touch) { after_ = o.tool; temps.y = o.temp; }
  }

  // Which way is out, seen from above. Near a joint the direction turns toward the next bead.
  let bend = min(len * 0.5, 0.5);
  var side = s;
  if (j0.smooth_) { side = mix(j0.side, side, saturate(u / bend)); }
  if (j1.smooth_) { side = mix(j1.side, side, saturate((len - u) / bend)); }
  var e = normalize(side) * select(-1.0, 1.0, v > 0.0);
  var q = abs(v);
  if (u < 0.0 && !j0.smooth_) { q = length(rel); e = rel / max(q, 1e-5); }
  let rel1 = p.xy - b.b.xy;
  if (u > len && !j1.smooth_) { q = length(rel1); e = rel1 / max(q, 1e-5); }

  let w = mix(j0.w, j1.w, saturate(u / len));
  let r = b.h * 0.5;
  let rx = sideRadius(w, b.h);
  let flat_ = w * 0.5 - rx;
  let top = mix(b.a.z, b.b.z, saturate(u / len));
  let y = clamp((p.z - top + r) / r, -1.0, 1.0);
  let toEye = normalize(select(view.eye.xyz, view.eye.xyz - p, view.eye.w > 0.5));
  let mmPx = 1.0 / pixelsPerMm(p);

  var n: vec3f;
  var groove: f32;
  var blur: f32;            // 0: the bead's shape is resolved. 1: many beads per pixel
  if (q > flat_ && abs(y) < 0.999) {
    let t = sqrt(1.0 - y * y);
    // Starts from the slight tilt the flat top ends with, so the edge doesn't glint twice.
    n = normalize(vec3f(e * max(t * r / rx, EDGE), y));
    groove = mix(0.3, 1.0, smoothstep(0.0, 0.75, t));
    blur = smoothstep(0.17, 0.5, mmPx / (b.h * max(length(toEye.xy), 0.12)));
    n = normalize(mix(n, vec3f(e, 0.0), blur * 0.92));
    groove = mix(groove, 0.8, blur);
  } else {
    let x = saturate(q / max(flat_, 1e-3));
    n = normalize(vec3f(e * EDGE * x * x * x, sign(y)));
    groove = 1.0;
    blur = smoothstep(0.17, 0.5, mmPx / (w * max(abs(toEye.z), 0.12)));
    n = normalize(mix(n, vec3f(0, 0, sign(y)), blur * 0.92));
    groove = mix(groove, 0.9, blur);
  }

  if (blur > 0.02) {
    var m = slopeAt(vec2i(px), z, p, n);
    m *= select(-1.0, 1.0, dot(m, toEye) > 0.0);
    n = normalize(mix(n, m, blur * 0.85));
  }

  // Color.
  var base = strand(b.tool, before, after_, saturate(u / len));
  if (look.temp.z > 0.5) {
    // Colors that stand for something: no light through them, so they match a legend.
    if (look.temp.z < 1.5) { base = vec4f(look.kind[min(b.kind, 15u)].rgb, 0); }
    else if (look.temp.z > 2.5) {
      base = vec4f(NOT_COMPARED, 0);
      if (i < arrayLength(&marks)) {
        let m = vec2i(vec2u(marks[i] << 16u, marks[i])) >> vec2u(16u);
        if (m.x > ${UNMARKED} && m.y > ${UNMARKED}) {
          let miss = mix(f32(m.x), f32(m.y), saturate(u / len)) * 0.001;
          let slope = abs(f32(m.y - m.x)) * 0.001 / len;
          base = vec4f(missColor(miss, look.temp.x, look.temp.y, clamp(slope * mmPx, 1e-5, 0.02)), 0);
        }
      }
    } else {
      let t = saturate(u / len);
      let temp = mix(b.temp, select(temps.y, temps.x, t < 0.5), abs(t - 0.5));
      base = vec4f(heat((temp - look.temp.x) / max(look.temp.y - look.temp.x, 1.0)), 0);
      if (b.temp < 1.0) { base = vec4f(0.2, 0.2, 0.2, 0); }     // the simulator didn't say
    }
  }
  var rgb = base.rgb;
  var rough = look.gloss.x;
  // Nothing real is perfectly even: each layer cools a little differently, and up close the
  // surface has a fine grain. Looks only; it isn't simulated.
  let loose = i >= view.looseFrom;
  let own = select(p, asLaid(p), loose);
  let layer = floor(b.a.z * 100.0 + 0.5);
  let uneven = (hash1(layer) - 0.5) * 2.0 * look.gloss.z + (noise3(own * vec3f(0.35, 0.35, 3.0)) - 0.5) * look.gloss.z;
  rgb *= 1.0 + uneven;
  rough += uneven * 0.6;
  let grain = look.gloss.y * (1.0 - smoothstep(0.004, 0.025, mmPx));
  if (grain > 0.0) {
    // Two sizes of bump, about 40 and 12 thousandths of a millimeter.
    var tilt = vec3f(0);
    for (var o = 0u; o < 2u; o++) {
      let k = own * select(80.0, 25.0, o == 0u);
      let c = noise3(k);
      tilt += vec3f(noise3(k + vec3f(0.4, 0, 0)), noise3(k + vec3f(0, 0.4, 0)), noise3(k + vec3f(0, 0, 0.4))) - c;
    }
    n = normalize(n - tilt * grain);
  }
  // Bumps too small to see spread the highlight instead.
  rough = clamp(sqrt(rough * rough + blur * 0.3), 0.05, 1.0);

  let lit = lightAt(p, n, vec2f(px), mmPx);
  let sky = skyAt(p, n, vec2f(px));
  if (f32(i) + 1.0 == look.gloss.w) { rgb = mix(rgb, vec3f(1, 0.9, 0.2), 0.8); }

  textureStore(outNormal, px, vec4f(oct(normalize(view.normal * n)), groove * mix(0.2, 1.0, sky), lit.shadow * mix(0.45, 1.0, groove)));
  textureStore(outColor, px, vec4f(sqrt(saturate(rgb)), rough));
  // Below 0: this pixel moves with the loose print.
  let through = lit.through * base.a;
  textureStore(outDepth, px, vec4f(-view.near / z, select(through, -1.0 - through, loose), 0, 0));
}
`;
