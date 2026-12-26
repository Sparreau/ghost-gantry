// Thin outlines around the part under the mouse and the chosen part, drawn over the finished
// picture so they never disturb the averaging behind it.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import type { Part } from '../model/types';

const { Fn, vec2, vec3, vec4, float, texture, uv, uniform, max, mix, smoothstep } = T;

export class Outline {
  private target = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false });
  private scene = new THREE.Scene();
  private hover = new THREE.MeshBasicNodeMaterial({ depthTest: false, side: THREE.DoubleSide });
  private chosen = new THREE.MeshBasicNodeMaterial({ depthTest: false, side: THREE.DoubleSide });
  private hoverGroup = new THREE.Group();
  private chosenGroup = new THREE.Group();
  private pixel = uniform(new THREE.Vector2(1, 1));
  private on = uniform(0);
  private shown: THREE.Mesh[] = [];
  private last = '';

  constructor(private renderer: THREE.WebGPURenderer, private camera: THREE.Camera) {
    this.hover.colorNode = vec4(1, 0, 0, 1); this.chosen.colorNode = vec4(0, 1, 0, 1);
    this.hover.blending = this.chosen.blending = THREE.AdditiveBlending;
    this.hover.transparent = this.chosen.transparent = true;
    this.scene.add(this.hoverGroup, this.chosenGroup);
    this.target.texture.generateMipmaps = false;
  }

  /** Lays the outlines over a finished picture. */
  over(picture: any) {
    const mask = texture(this.target.texture);
    return Fn(() => {
      const at = uv();
      const base = picture.toVar();
      const here = mask.sample(at).rg.toVar();
      const near = vec2(0).toVar();
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        near.assign(max(near, mask.sample(at.add(vec2(Math.cos(a) * 1.6, Math.sin(a) * 1.6).mul(this.pixel))).rg));
      }
      const edge = near.sub(here).clamp(0, 1).mul(this.on);
      const lit = mix(base.rgb, vec3(0.93, 0.91, 0.87), edge.x.mul(0.55));
      return vec4(mix(lit, vec3(1.0, 0.98, 0.94), smoothstep(float(0), float(1), edge.y).mul(0.95)), 1);
    })();
  }

  set(hover: Part | null, chosen: Part | null) {
    const fill = (group: THREE.Group, part: Part | null, material: THREE.Material) => {
      group.clear();
      for (const m of part?.meshes ?? []) {
        const copy = new THREE.Mesh(m.geometry, material);
        copy.matrixAutoUpdate = false; copy.matrixWorldAutoUpdate = false; copy.matrixWorld = m.matrixWorld; copy.frustumCulled = false;
        group.add(copy); this.shown.push(m);
      }
    };
    this.shown = [];
    fill(this.hoverGroup, hover === chosen ? null : hover, this.hover);
    fill(this.chosenGroup, chosen, this.chosen);
    this.on.value = hover || chosen ? 1 : 0;
    this.last = '';
  }

  /** Redraws the mask if the view, the choice, or a chosen part's place changed. */
  update() {
    if (!this.on.value) return;
    const { renderer, camera } = this;
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const key = `${size.x},${size.y},${[camera, ...this.shown].map((o) => o.matrixWorld.elements.map((v) => v.toFixed(6)))}`;
    if (key === this.last) return;
    this.last = key;
    this.target.setSize(size.x, size.y);
    this.pixel.value.set(1 / size.x, 1 / size.y);
    const before = renderer.getRenderTarget(), clear = renderer.getClearColor(new THREE.Color() as any).clone(), alpha = renderer.getClearAlpha();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 1);
    renderer.render(this.scene, camera);
    renderer.setRenderTarget(before);
    renderer.setClearColor(clear, alpha);
  }

  invalidate() { this.last = ''; }
}
