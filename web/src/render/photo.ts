// Photo mode: traces light through the same scene, camera and lights as the live view, then gives
// the picture the same finish.
import { keepFullColors, packTexturesOnce } from './pathtracer-shim';
import * as THREE from 'three/webgpu';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/webgpu';
import { PhysicalCamera } from 'three-gpu-pathtracer';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { T } from '../tsl';
import { develop } from './develop';
import type { LiveView } from './live';

export class PhotoMode {
  tracer: any = null;
  samples = 0;
  target = 400;
  ready = false;
  stage = '';
  /** Seconds it took, once it's finished, and an honest guess at what's left before that. */
  took: number | null = null;
  left: number | null = null;
  private begun = 0;
  private since: { at: number; samples: number } | null = null;
  private cam = new (PhysicalCamera as any)();
  private rt = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private pipeline: any;
  private away: { object: THREE.Object3D; parent: THREE.Object3D; index: number }[] = [];
  private env: THREE.Texture | null = null;
  /** Things only photo mode draws, asked for each time it starts. */
  extras: () => THREE.Object3D[] = () => [];
  private added: THREE.Object3D[] = [];
  onprogress: (p: { stage: string; samples: number; target: number; progress: number | null }) => void = () => {};

  constructor(private renderer: THREE.WebGPURenderer, private scene: THREE.Scene, private camera: THREE.PerspectiveCamera, private live: LiveView) {}

  async begin() {
    const { renderer, scene, camera } = this;
    if (!this.tracer) {
      this.tracer = new (WebGPUPathTracer as any)(renderer);
      keepFullColors(this.tracer); packTexturesOnce(this.tracer);
      this.tracer.setBVHWorker(GenerateMeshBVHWorker);
      this.tracer.renderToCanvas = false;
      this.tracer.commonAttributes = ['normal'];   // tangents take seconds for a whole printer, see below
      this.tracer.maxBounces = 8;
      this.tracer.dynamicLowRes = false;
      this.tracer.fadeDuration = 0;
      this.tracer.renderDelay = 0;
      this.tracer.targetFrameTime = 40;
      this.tracer.filterGlossyFactor = 0.5;
      this.tracer.clampIndirect = 6;   // white is about 1; stops lone paths that hit an LED leaving bright specks
      this.tracer.addEventListener('progress', (e: any) => {
        this.stage = e.stage;
        if (e.samples) this.samples = e.samples.avg;
        this.reckon();
        this.onprogress({ stage: e.stage, samples: this.samples, target: this.target, progress: e.progress });
      });
      // The tracer hides shader errors; report them.
      const compile = (renderer as any).compileComputeAsync;
      (renderer as any).compileComputeAsync = async (...a: any[]) => { try { return await compile.apply(renderer, a); } catch (e) { console.error('Photo mode shader failed:', e); throw e; } };
      this.pipeline = new (THREE as any).RenderPipeline(renderer, develop(T.texture(this.rt.texture)));
    }
    this.ready = false; this.samples = 0; this.took = this.left = this.since = null; this.begun = performance.now();
    this.tracer.maxSamples = this.target;
    // Hiding isn't enough: the tracer still loads hidden objects and builds their shaders.
    this.putBack();
    this.added = this.extras();   // first, as some are made from what's about to be taken away
    const live: THREE.Object3D[] = [];
    scene.traverse((o) => { if (o.userData.liveOnly || !o.visible) live.push(o); });
    this.away = live.map((object) => ({ object, parent: object.parent!, index: object.parent!.children.indexOf(object) }));
    for (const { object, parent } of this.away) parent.children.splice(parent.children.indexOf(object), 1);
    for (const o of this.added) { scene.add(o); o.updateMatrixWorld(true); }
    // Only normal maps need tangents, and only the room has any.
    scene.traverse((o) => {
      const { geometry: g, material: m } = o as THREE.Mesh;
      if (g && !g.attributes.tangent && g.index && g.attributes.uv && [m].flat().some((x) => (x as THREE.MeshStandardMaterial)?.normalMap)) g.computeTangents();
    });
    // The live view's captured surroundings stand in for the real room, which photo mode traces.
    this.env = scene.environment; scene.environment = null;
    camera.updateMatrixWorld();
    this.cam.copy(camera, false);
    this.cam.matrixWorld.copy(camera.matrixWorld);
    // copy() from an ordinary camera leaves the lens fields undefined, so set every one
    this.cam.bokehSize = this.live.aperture.value * 2 * 1000;
    this.cam.focusDistance = this.live.focus.value;
    this.cam.apertureBlades = 0; this.cam.apertureRotation = 0; this.cam.anamorphicRatio = 1;
    this.cam.updateProjectionMatrix();
    await this.tracer.setScene(scene, this.cam);
    this.ready = true;
  }

  private reckon() {
    const now = performance.now(), { samples, target } = this;
    if (this.stage !== 'rendering' || !samples) return;
    if (samples >= target - 0.5) { this.took ??= (now - this.begun) / 1000; this.left = null; return; }
    this.since ??= { at: now, samples };
    const passed = (now - this.since.at) / 1000, done = samples - this.since.samples;
    this.left = passed > 2 && done > 1 ? ((target - samples) * passed) / done : null;
  }

  /** Returns the live view's own objects to where they were. */
  private putBack() {
    for (const { object, parent, index } of [...this.away].reverse()) parent.children.splice(Math.min(index, parent.children.length), 0, object);
    this.away = [];
  }

  render() {
    if (!this.tracer || !this.ready) return;
    const s = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.rt.setSize(s.x, s.y);
    this.tracer.renderSample();
    this.tracer.renderTo(this.rt, { output: 'beauty', resize: false });
    if (this.samples >= 2) this.pipeline.render();   // until then the live picture stays up
  }

  /** Saves what's on screen as a PNG, with the logo in its corner. */
  async save(name: string) {
    const logo = new Image(); logo.src = '/logo.png';
    const drawn = await logo.decode().then(() => true, () => false);   // a photo without it is still a photo
    this.pipeline.render();
    const from = this.renderer.domElement, sheet = document.createElement('canvas'), g = sheet.getContext('2d')!;
    sheet.width = from.width; sheet.height = from.height;
    g.drawImage(from, 0, 0);
    if (drawn) {
      const w = Math.min(from.width * 0.13, logo.naturalWidth), h = (w * logo.naturalHeight) / logo.naturalWidth, gap = from.width * 0.012;
      g.globalAlpha = 0.7; g.imageSmoothingQuality = 'high';
      g.drawImage(logo, from.width - w - gap, from.height - h - gap, w, h);
    }
    const blob = await new Promise<Blob | null>((done) => sheet.toBlob(done, 'image/png'));
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${name}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  end() {
    this.putBack();
    for (const o of this.added) this.scene.remove(o);
    this.added = [];
    if (this.env) this.scene.environment = this.env;
    this.ready = false;
  }
}
