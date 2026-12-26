// The shade the printer throws on the room. The room's light is baked without the printer, so this works
// out how much of each lamp's light the printer keeps from every spot of the walls and shelves, in the
// same layout as the baked maps, and the room takes that off.
//
// The printer is seen from many points on each lamp, one after another. What a point can't reach, and
// what the bench or a shelf doesn't already keep from it, goes into the sum, so the edges come out as soft as the lamp is large. It takes a second and then costs one
// texture. It's worked out again when the printer's outline changes: doors, panels, a new printer.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import type { AreaLight } from './lights';

const POINTS = 64, DEPTH = 1024, SIZE = 1024;
const { vec4, float, positionWorld, normalWorld, dot, uniform, texture } = T;

const flat = new THREE.MeshBasicNodeMaterial(); flat.name = 'keeps light away'; flat.side = THREE.DoubleSide; flat.blending = THREE.NoBlending;

interface Eye { lamp: AreaLight; camera: THREE.PerspectiveCamera; seen: THREE.RenderTarget; room: THREE.RenderTarget; at: any; facing: any; toMap: any; area: any }

export class PrinterShade {
  private sum = target(); private shown = target();
  /** What each lamp loses, by channel, for one unit of its brightness; in alpha, how far along the sum is. */
  private readonly read: any; private readonly old: any;
  /** From the old shade to the new one. */
  private fade = uniform(1);
  private eyes: Eye[];
  private paper = new THREE.Scene(); private room = new THREE.Scene();
  private flatten = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private step = 0;

  constructor(lamps: AreaLight[], private casters: number) {
    this.read = texture(this.shown.texture, T.uv(1)); this.old = texture(this.sum.texture, T.uv(1));
    this.eyes = lamps.map((lamp) => {
      const depths = () => new THREE.RenderTarget(DEPTH, DEPTH, { type: THREE.UnsignedByteType, format: THREE.RedFormat, depthTexture: new THREE.DepthTexture(DEPTH, DEPTH, THREE.FloatType) });
      const camera = new THREE.PerspectiveCamera(140, 1, 0.03, 6); camera.layers.set(casters);
      camera.coordinateSystem = THREE.WebGPUCoordinateSystem; camera.updateProjectionMatrix();
      return { lamp, camera, seen: depths(), room: depths(), at: uniform(new THREE.Vector3()), facing: uniform(new THREE.Vector3()), toMap: uniform(new THREE.Matrix4()), area: uniform(0) };
    });
  }

  /** What's left of a lamp's baked light. Never less than what comes by way of the walls. */
  left(light: any, lamp: number) {
    const of = (map: any) => map.element(lamp).div(map.a.max(1e-3)), lost = T.mix(of(this.old), of(this.read), this.fade);
    return light.sub(lost).max(light.mul(0.12));
  }

  /** `meshes` take all their light from maps; `all` are everything in the room. */
  cover(meshes: THREE.Mesh[], all: THREE.Mesh[]) {
    const m = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, depthTest: false, depthWrite: false, transparent: true });
    m.name = 'printer shade'; m.blending = THREE.CustomBlending; m.blendSrc = m.blendDst = m.blendSrcAlpha = m.blendDstAlpha = THREE.OneFactor;
    m.vertexNode = vec4(T.uv(1).x.mul(2).sub(1), float(1).sub(T.uv(1).y.mul(2)), 0, 1);
    const lost = this.eyes.map((e) => {
      const to = e.at.sub(positionWorld).toVar(), d2 = dot(to, to), way = to.div(d2.sqrt()).toVar();
      /** Is something in `map` in front of this point, seen from `off` meters above the surface? */
      const behind = (map: THREE.RenderTarget, off: number) => {
        const p = e.toMap.mul(vec4(positionWorld.add(normalWorld.mul(off)), 1)).toVar(), on = p.xyz.div(p.w).toVar(), at = on.xy.mul(T.vec2(0.5, -0.5)).add(0.5);
        const inside = p.w.greaterThan(0).and(at.x.greaterThan(0)).and(at.x.lessThan(1)).and(at.y.greaterThan(0)).and(at.y.lessThan(1));
        return inside.and(T.textureLoad(map.depthTexture!, T.ivec2(at.clamp(0, 0.9999).mul(DEPTH))).x.lessThan(on.z));
      };
      const share = dot(normalWorld, way).max(0).mul(dot(e.facing, way).negate().max(0)).div(d2).mul(e.area);
      return behind(e.seen, 0.002).and(behind(e.room, 0.02).not()).select(share, 0);
    });
    m.fragmentNode = vec4(lost[0], lost[1], lost[2], 1).div(POINTS);
    const put = (mesh: THREE.Mesh, to: THREE.Scene, material: THREE.Material) => {
      const copy = new THREE.Mesh(mesh.geometry, material); copy.matrixAutoUpdate = false; copy.frustumCulled = false; copy.layers.enable(this.casters);
      mesh.updateWorldMatrix(true, false); copy.matrix.copy(mesh.matrixWorld); to.add(copy);
    };
    for (const mesh of meshes) put(mesh, this.paper, m);
    for (const mesh of all) put(mesh, this.room, flat);
  }

  /** Starts over. The old shade stays until the new one is done. */
  begin() { this.step = 0; this.busy = true; this.fade.value = 1; }
  busy = false;

  /** Looks from the next points, then fades to the new shade over `dt` seconds a call. True when the walls changed. */
  update(renderer: THREE.WebGPURenderer, scene: THREE.Scene, points = 1, dt = Infinity): boolean {
    if (!this.busy) {
      if (this.fade.value >= 1) return false;
      this.fade.value = Math.min(1, this.fade.value + dt / 0.5); return true;
    }
    const was = { target: renderer.getRenderTarget(), override: scene.overrideMaterial, background: scene.background, clear: renderer.autoClear, color: renderer.getClearColor(new THREE.Color() as any).clone(), alpha: renderer.getClearAlpha() };
    renderer.setClearColor(0x000000, 0);
    for (; points > 0 && this.step < POINTS; points--, this.step++) {
      scene.overrideMaterial = flat; scene.background = null; renderer.autoClear = true;
      this.eyes.forEach((e, k) => {
        const i = this.step + 1 + k * 17, { lamp, camera } = e;
        lamp.updateWorldMatrix(true, false);
        camera.position.set((((i * 0.7548776662) % 1) - 0.5) * lamp.width, (((i * 0.5698402909) % 1) - 0.5) * lamp.height, 0).applyMatrix4(lamp.matrixWorld);
        camera.quaternion.setFromRotationMatrix(rotation.extractRotation(lamp.matrixWorld));   // a lamp looks along its own -Z, as a camera does
        camera.updateMatrixWorld(); camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
        renderer.setRenderTarget(e.seen); renderer.render(scene, camera);
        renderer.setRenderTarget(e.room); renderer.render(this.room, camera);
        e.at.value.copy(camera.position); e.facing.value.set(0, 0, -1).transformDirection(camera.matrixWorld); e.area.value = lamp.width * lamp.height;
        e.toMap.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      });
      renderer.autoClear = this.step === 0;
      renderer.setRenderTarget(this.sum); renderer.render(this.paper, this.flatten);
    }
    scene.overrideMaterial = was.override; scene.background = was.background; renderer.autoClear = was.clear; renderer.setClearColor(was.color, was.alpha); renderer.setRenderTarget(was.target);
    if (this.step < POINTS) return false;
    [this.sum, this.shown] = [this.shown, this.sum]; this.read.value = this.shown.texture; this.old.value = this.sum.texture; this.busy = false;
    this.fade.value = Math.min(1, dt / 0.5);
    return true;
  }
}

const rotation = new THREE.Matrix4();
function target() {
  const t = new THREE.RenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType, depthBuffer: false });
  t.texture.minFilter = t.texture.magFilter = THREE.LinearFilter; t.texture.generateMipmaps = false; t.texture.name = 'printer shade';
  return t;
}
