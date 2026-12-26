// Averages many slightly different frames while nothing moves. Each frame samples a different point
// inside every pixel, on the lens and on the lights, so edges, blur and soft shadows all settle.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';

const { Fn, uv, uniform, ivec2, mix, min, passTexture, context } = T;
const quad = new THREE.QuadMesh(new THREE.NodeMaterial());
const size = new THREE.Vector2();
let saved: any;

export class AccumulateNode extends (THREE as any).TempNode {
  static get type() { return 'AccumulateNode'; }
  /** Frames already averaged. Zero starts over. */
  count = uniform(0);
  /** Off, it keeps the picture it has. */
  on = true;
  private a: THREE.RenderTarget;
  private b: THREE.RenderTarget;
  private material = new THREE.NodeMaterial();
  private prev: any;
  private out: any;

  constructor(private input: any) {
    super('vec4');
    const make = () => {
      const t = new THREE.RenderTarget(1, 1, { depthBuffer: false, type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      t.texture.name = 'Accumulate';
      return t;
    };
    this.a = make(); this.b = make();
    this.prev = T.texture(this.a.texture);
    this.out = passTexture(this, this.b.texture);
    (this as any).updateBeforeType = (THREE as any).NodeUpdateType.FRAME;
  }

  getTextureNode() { return this.out; }

  updateBefore(frame: any) {
    if (!this.on) return;
    const { renderer } = frame;
    const U = (THREE as any).RendererUtils;
    saved = U.resetRendererState(renderer, saved);
    renderer.getDrawingBufferSize(size);
    this.a.setSize(size.x, size.y); this.b.setSize(size.x, size.y);
    [this.a, this.b] = [this.b, this.a];
    this.prev.value = this.a.texture;
    this.out.value = this.b.texture;
    renderer.setRenderTarget(this.b);
    quad.material = this.material;
    (quad as any).name = 'Accumulate';
    quad.render(renderer);
    renderer.setRenderTarget(null);
    U.restoreRendererState(renderer, saved);
  }

  setup(builder: any) {
    this.input.build(builder);
    const result = Fn(() => {
      const at = ivec2(uv().mul(T.vec2(this.input.size())));
      const now = min(this.input.load(at).rgb.max(0), 24);
      const before = this.prev.load(at).rgb;
      return T.vec4(mix(before, now, T.float(1).div(this.count.add(1))), 1);
    })();
    (this.material as any).contextNode = context(builder.getSharedContext());
    this.material.fragmentNode = result;
    this.material.needsUpdate = true;
    return this.out;
  }

  dispose() { this.a.dispose(); this.b.dispose(); this.material.dispose(); super.dispose(); }
}
