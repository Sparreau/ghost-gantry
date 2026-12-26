// Compiles the page's shaders side by side. three.js makes each one the moment it's first drawn, and
// Chrome then compiles them one after another while the page waits: over 20 seconds for this scene.
//
// While this is on, a shader is asked for without waiting, and whatever needs it is left out of the
// picture. So: draw everything once, wait, and draw again until nothing new was asked for.
import type * as THREE from 'three/webgpu';

export class Warmup {
  private waiting: Promise<void>[] | null = null;
  asked = 0; ready = 0;

  constructor(renderer: THREE.WebGPURenderer) {
    const { _pipelines: pipelines, backend } = renderer as any;
    const count = (make: (promises: Promise<void>[] | null) => unknown, given: Promise<void>[] | null) => {
      const list = given ?? this.waiting, before = list?.length ?? 0, out = make(list);
      if (list && list === this.waiting) for (const p of list.slice(before)) { this.asked++; void p.then(() => { this.ready++; }); }
      return out;
    };
    const { getForRender, getForCompute } = pipelines, { draw, compute } = backend;
    pipelines.getForRender = (object: unknown, given = null) => count((l) => getForRender.call(pipelines, object, l), given);
    pipelines.getForCompute = (node: unknown, bindings: unknown, given = null) => count((l) => getForCompute.call(pipelines, node, bindings, l), given);
    const missing = (pipeline: unknown) => this.waiting !== null && !backend.get(pipeline).pipeline;
    backend.draw = (object: any, info: unknown) => { if (!missing(object.pipeline)) draw.call(backend, object, info); };
    backend.compute = (group: unknown, node: unknown, bindings: unknown, pipeline: unknown, ...rest: unknown[]) => { if (!missing(pipeline)) compute.call(backend, group, node, bindings, pipeline, ...rest); };
  }

  /** Calls `draw` until all it needs is compiled. `say` hears the share that's ready, 0 to 1. */
  async run(draw: () => void, say: (share: number) => void = () => {}) {
    this.waiting = [];
    try {
      for (let round = 0; round < 6; round++) {
        draw();
        const now = this.waiting.splice(0); if (!now.length) return;
        const told = setInterval(() => say(this.ready / this.asked), 100);
        try { await Promise.all(now); } finally { clearInterval(told); }
      }
    } finally { this.waiting = null; }
  }
}
