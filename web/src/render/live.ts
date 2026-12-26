// The live view: one pass for depth and normals, screen-space bounced light, the lit scene,
// temporal anti-aliasing and depth of field while moving, and frame averaging once still.
import * as THREE from 'three/webgpu';
import { ssgi } from 'three/addons/tsl/display/SSGINode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { reprojectedBeauty } from 'three/addons/tsl/display/ReprojectedBeautyNode.js';
import { T } from '../tsl';
import { AccumulateNode } from './accumulate';
import { develop } from './develop';
import { lensBlur } from './lens';
import { settling } from '../materials/noise';
import { areaShadows, setShadowQuality } from '../scene/lights';
import { inside } from '../scene/inside';
import { ledShadows } from '../scene/toolhead-lights';

const { pass, mrt, vec3, vec4, float, uniform, sample, screenUV, rtt, velocity, velocityViewZ, normalViewGeometry, packNormalToRGB, unpackRGBToNormal, mix } = T;

export type Quality = 'low' | 'medium' | 'high' | 'ultra';

interface Preset { gi: boolean; giScale: number; slices: number; steps: number; blocker: number; filter: number; dof: boolean; /** Samples in the moving lens blur. */ lens: number; settle: number; /** The most pixels to draw, in millions: 3.7 is 2560x1440, and 5 is 3440x1440. */ pixels: number }

export const PRESETS: Record<Quality, Preset> = {
  low: { gi: true, giScale: 0.5, slices: 1, steps: 6, blocker: 5, filter: 6, dof: false, lens: 24, settle: 128, pixels: 3.7 },
  medium: { gi: true, giScale: 0.5, slices: 1, steps: 10, blocker: 7, filter: 9, dof: true, lens: 32, settle: 192, pixels: 3.7 },
  high: { gi: true, giScale: 1, slices: 1, steps: 12, blocker: 8, filter: 12, dof: true, lens: 48, settle: 256, pixels: 3.7 },
  ultra: { gi: true, giScale: 1, slices: 2, steps: 16, blocker: 16, filter: 24, dof: true, lens: 80, settle: 512, pixels: Infinity },
};

/** Still frames before averaging starts; until then the moving picture is better. */
const SKIP = 3;
/** The first averaged frames are rough, each with its own hard shadows and its own spot on the lens. So
 * this many are drawn before any is shown, and then the average takes over in this many more. */
const HIDDEN = 8, FADE = 24;
/** Frames in which the average gives way when something moves. When the camera does, it's gone sooner: by
 * the time the picture has moved this many pixels, or it would be seen double. */
const LEAVE = 8, LEAVE_PX = 16;

/** How much closer the lit pass is drawn, in depth-buffer units: about 0.01 mm at half a meter. */
const NUDGE = 1e-6;

export class LiveView {
  pipeline: any;
  accumulate!: AccumulateNode;
  /** Distance in meters from the lens to what's sharp, and the lens opening's radius in meters. */
  focus = uniform(0.4);
  aperture = uniform(0.0016);
  settled = uniform(0);
  /** How much nearby parts hold back the room's soft light, and how sharply they hold back its reflections. */
  shade = uniform(0.85);
  gloss = uniform(3);
  /** The most light a surface passes on to its neighbors. White paper in the room is about 1. */
  brightest = uniform(2);
  gi: any;
  nudge = NUDGE;
  private lit: THREE.RenderTarget | null = null;
  preset: Preset = PRESETS.high;
  private still = 0;
  private again = false;
  /** Seconds without a change before averaging starts. A print that runs stands still for a few frames
   * all the time, when a layer ends or the connection stutters, and it mustn't show. */
  patience = 0.3;
  private since = 0;
  /** The moving picture, kept as it was while the average builds up behind it. */
  private kept: any;
  /** How much of the average shows. */
  private shown = 0;
  /** Where the camera stood in the last frame, and whether that one was averaged. */
  private stood = { world: new THREE.Matrix4(), view: new THREE.Matrix4(), lens: new THREE.Matrix4(), averaged: false };
  private nobody = new THREE.Object3D();
  private turns = 0;
  private passes: any[] = [];
  private lens = new THREE.Vector2();
  private pixelScale = uniform(1);

  constructor(private renderer: THREE.WebGPURenderer, private scene: THREE.Scene, private camera: THREE.PerspectiveCamera, public quality: Quality) {
    // Done with the viewport's depth range, which moves everything alike whatever its shader does.
    const backend = (renderer as any).backend, begin = backend.beginRender;
    backend.beginRender = (context: any) => {
      begin.call(backend, context);
      if (this.lit && context.renderTarget === this.lit) backend.get(context).currentPass.setViewport(0, 0, context.width, context.height, 0, 1 - this.nudge);
    };
    this.build();
  }

  build() {
    const { scene, camera, renderer } = this;
    const q = (this.preset = PRESETS[this.quality]);
    setShadowQuality(q.blocker, q.filter);
    this.pipeline?.dispose?.();
    this.pipeline = new (THREE as any).RenderPipeline(renderer);

    const pre = pass(scene, camera, { type: THREE.UnsignedByteType });
    pre.transparent = false;
    pre.setMRT(mrt({ output: packNormalToRGB(normalViewGeometry), velocity: vec3(velocity, velocityViewZ) }));
    pre.getTexture('velocity').type = THREE.HalfFloatType;
    const depth = pre.getTextureNode('depth');
    const normals = pre.getTextureNode();
    const motion = pre.getTextureNode('velocity');
    const normal = sample((at: any) => unpackRGBToNormal(normals.sample(at)));

    // The lit pass is the expensive one, so it only shades what the first pass found in front. It is
    // drawn a hair closer, because two shaders never land on exactly the same depth.
    const shared = q.gi;
    const beauty = shared ? pass(scene, camera, { depthTexture: pre.renderTarget.depthTexture, autoClearDepth: false }) : pass(scene, camera);
    this.passes = [pre, beauty];
    this.lit = shared ? beauty.renderTarget : null;
    if (shared) {
      // The first pass swaps between two depth textures, since reprojection needs the last frame's.
      // Follow it, or every other frame is tested against old depth and walls turn black.
      const draw = beauty.updateBefore;
      beauty.updateBefore = (frame: any) => { beauty.renderTarget.depthTexture = pre.renderTarget.depthTexture; draw.call(beauty, frame); };
    }
    const color = beauty.getTextureNode('output');

    this.gi = null;
    if (q.gi) {
      // A highlight on the brass nozzle is a hundred times brighter than white and a few pixels wide.
      // The few rays that hit it would leave orange specks on the plate, so nothing bounces more than this.
      const before = reprojectedBeauty(beauty, pre) as any;
      const g: any = ssgi(rtt(vec4(before.rgb.mul(this.brightest.div(before.r.max(before.g).max(before.b).max(this.brightest))), before.a)) as any, depth, normal, camera);
      g.sliceCount.value = q.slices;
      g.stepCount.value = q.steps;
      g.resolutionScale = q.giScale;
      g.useScreenSpaceSampling.value = false;
      g.radius.value = 0.10;          // meters: a toolhead's own nooks, not the whole room
      g.thickness.value = 0.012;
      g.expFactor.value = 2;
      g.giIntensity.value = 3.2;
      g.aoIntensity.value = 1;
      this.gi = g;
      const ao = g.getAONode(), bounce = g.getGINode();
      const near = T.vec4(bounce.sample(screenUV).rgb, ao.sample(screenUV).r.oneMinus());
      // A print stands deeper inside than most, and takes less of its shade from the screen.
      const within = (held: any, builder: any) => held.oneMinus().mul(inside.left(builder.material?.name === 'beads' ? inside.soft.mul(1.6) : inside.soft, builder)).oneMinus();
      beauty.contextNode = T.context(null, {
        // Beads work out the shade between themselves, so they take less of it from the screen.
        indirectDiffuse: T.Fn((_: any, builder: any) => vec4(near.rgb.mul(Math.PI), within(near.a.mul(builder.material?.name === 'beads' ? 0.4 : this.shade), builder)))(),
        // Where nearby parts block the room, reflections show those parts' light instead. The power is
        // tuned against photo mode: too low and shaded red plastic turns brown.
        indirectSpecular: T.Fn((_: any, builder: any) => vec4(near.rgb, within(builder.material?.name === 'beads' ? near.a.mul(0.5) : near.a.oneMinus().max(0).pow(this.gloss).oneMinus(), builder)))(),
      });
    }

    const smooth: any = traa(color, depth, motion, camera);
    // While averaging, spread each pixel's samples over its neighbors too (a tent filter). Sampling
    // only inside the pixel turns fine layer lines into moiré.
    const offset = smooth.setViewOffset;
    smooth.setViewOffset = (w: number, h: number) => {
      offset.call(smooth, w, h);
      const i = this.turn - SKIP; if (i <= 0) return;
      const x = ((i * 0.4142135624) % 1) - 0.5, y = ((i * 0.7320508076) % 1) - 0.5;
      camera.projectionMatrix.premultiply(new THREE.Matrix4().makeTranslation((2 * x) / w, (2 * y) / h, 0));
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    };
    let moving: any = smooth;
    if (q.dof) {
      // The blur a real lens gives grows with (distance - focus) / distance and levels off.
      const z = (shared ? pre : beauty).getViewZNode().negate();
      const blur = z.sub(this.focus).div(z).mul(this.aperture).div(this.focus).mul(this.pixelScale);
      moving = lensBlur(T.convertToTexture(smooth), blur, q.lens);
    }

    this.accumulate = new AccumulateNode(color);
    // What only `kept` needs, such as the anti-aliasing's memory, stands still along with it. So when things
    // move again, that memory is of the last moving frame and not of the averaged ones' odd viewpoints.
    this.kept = rtt(vec4((moving === smooth ? T.convertToTexture(smooth) : moving).rgb, 1));
    const both = rtt(vec4(mix(this.kept.rgb, this.accumulate.getTextureNode().rgb, this.settled), 1));
    this.pipeline.outputNode = develop(both, true);
    this.pipeline.needsUpdate = true;
    this.still = 0;
  }

  setQuality(q: Quality) { this.quality = q; this.build(); }

  /** Call when the camera moved, with true when anything in the scene did, or with 'all' when every
   * shadow has to be right at once. */
  disturb(scene: boolean | 'all' = false) { this.still = this.turn = 0; this.since = performance.now(); if (scene) this.reshade = true; if (scene === 'all') this.streak = 0; }
  /** Call when only a small light changed: the picture stays averaged, over the last half second. */
  flicker() { this.still = Math.min(this.still, SKIP + 24); }
  /** Counts the samples since the picture last moved, which each look from another spot. */
  private turn = 0;
  private reshade = true;
  /** Frames in a row in which something moved. */
  private streak = 0;
  /** Called before each frame with pixels per mm at one meter; returns true if it changed a shape. */
  prepare: (density: number, still: boolean) => boolean = () => false;

  /** Call when only what's drawn over the picture changed. */
  retouch() { this.again = true; }

  get frames() { return this.turn; }
  get done() { return this.still >= this.preset.settle; }

  /** Draws one frame. Returns false if the picture had settled and nothing was drawn. */
  render(): boolean {
    if (this.done && !this.again) return false;
    this.again = false;
    const { camera } = this;
    const n = this.still, waited = performance.now() - this.since >= this.patience * 1000;
    const { x: w, y: h } = this.renderer.getDrawingBufferSize(this.lens);
    for (const p of this.passes) p.setSize(w, h);   // both at once, since they share a depth texture
    this.pixelScale.value = h / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));

    this.prepare(this.pixelScale.value / 1000, n > SKIP || (n === SKIP && waited));
    const skip = SKIP;
    this.accumulate.count.value = Math.max(0, n - skip - 1);
    this.changeOver(n - skip);
    settling.value = n > skip ? 1 : 0;

    // Draw each shadow from a different point on its light; the average is the exact soft shadow.
    const lamps = Math.max(areaShadows.filter((s, k) => k > 0 && s.on.value).length, 1);
    areaShadows.forEach((shadow, k) => {
      if (!shadow.on.value) return;
      if (n <= skip) {
        // While only the camera moves, the maps already drawn still hold.
        // The window makes the strongest shadows. While things keep moving the lamps' take turns.
        const fresh = shadow.softness === 1 && (!this.reshade || (this.streak > 0 && k > 0 && (this.streak + k) % lamps !== 0));
        shadow.point.set(0, 0); shadow.softness = 1;
        if (!fresh) (shadow as any).needsUpdate = true;
        return;
      }
      (shadow as any).needsUpdate = true;
      const i = this.turn - skip + k * 37;
      shadow.point.set(((i * 0.7548776662 + 0.5) % 1) - 0.5, ((i * 0.5698402909 + 0.5) % 1) - 0.5);
      shadow.softness = 0.03;
    });

    if (n <= skip) { if (this.reshade) for (const s of ledShadows) (s as any).needsUpdate = true; this.streak = this.reshade ? this.streak + 1 : 0; this.reshade = false; }

    this.stood.world.copy(camera.matrixWorld); this.stood.view.copy(camera.matrixWorldInverse); this.stood.lens.copy(camera.projectionMatrix); this.stood.averaged = n > skip;
    // Move the camera around the lens opening, keeping the focus distance in place.
    const pos = camera.position.clone();
    const proj = camera.projectionMatrix.clone(), inv = camera.projectionMatrixInverse.clone();
    if (n > skip && this.aperture.value > 0) {
      const i = this.turn - skip;
      const r = Math.sqrt(((i * 0.8191725134) % 1)) * this.aperture.value;
      const a = ((i * 0.6710436067) % 1) * Math.PI * 2;
      const dx = Math.cos(a) * r, dy = Math.sin(a) * r;
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
      camera.position.addScaledVector(right, dx).addScaledVector(up, dy);
      const e = camera.projectionMatrix.elements;
      e[8] -= (e[0] * dx) / this.focus.value;
      e[9] -= (e[5] * dy) / this.focus.value;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      camera.updateMatrixWorld();
    }
    this.pipeline.render();
    camera.position.copy(pos);
    camera.projectionMatrix.copy(proj);
    camera.projectionMatrixInverse.copy(inv);
    camera.updateMatrixWorld();
    if (n !== SKIP || waited) { this.still++; this.turn++; }
    return true;
  }

  /** About how many pixels the picture's middle has moved since the last frame. */
  private travel() {
    const { camera, stood } = this, a = camera.matrixWorld.elements, b = stood.world.elements;
    const turn = Math.hypot(a[8] - b[8], a[9] - b[9], a[10] - b[10]) + Math.hypot(a[4] - b[4], a[5] - b[5], a[6] - b[6]);
    const step = Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]) / this.focus.value, zoom = Math.abs(camera.projectionMatrix.elements[5] / stood.lens.elements[5] - 1);
    return (turn + step + zoom) * this.pixelScale.value;
  }

  /** Goes between the moving picture and the average without a jump. `averaged` counts the frames in it. */
  private changeOver(averaged: number) {
    const { camera, stood } = this, on = averaged > 0;
    this.accumulate.on = on;                      // off, it keeps what it has, to fade out from
    this.kept.autoUpdate = !on;
    if (on) this.shown = averaged === 1 ? 0 : Math.max(this.shown, THREE.MathUtils.smoothstep(averaged, HIDDEN, HIDDEN + FADE));
    else if (this.shown) this.shown = Math.max(0, this.shown - 1 / LEAVE - this.travel() / LEAVE_PX);
    this.settled.value = this.shown;
    // Motion is measured from the last frame, which looked from its own spot on the lens. Tell it where the
    // camera really stood, or everything out of focus seems to have jumped.
    if (!on && stood.averaged) {
      const view = camera.matrixWorldInverse.clone(), lens = camera.projectionMatrix.clone();
      camera.matrixWorldInverse.copy(stood.view); camera.projectionMatrix.copy(stood.lens);
      (velocity as any).update({ frameId: -1 - this.turns++, camera, object: this.nobody });
      camera.matrixWorldInverse.copy(view); camera.projectionMatrix.copy(lens);
    }
  }
}
