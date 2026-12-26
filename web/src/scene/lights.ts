// Area lights that cast soft shadows. three.js area lights have no shadows of their own, so each
// one gets a shadow map drawn from its center, and the soft edge is worked out from the real size
// and shape of the light (percentage-closer soft shadows). Photo mode traces the same lights.
import * as THREE from 'three/webgpu';
import { RectAreaLightTexturesLib } from 'three/addons/lights/RectAreaLightTexturesLib.js';
import { T } from '../tsl';
import { pixelNoise } from '../materials/noise';

(THREE as any).RectAreaLightNode.setLTC(RectAreaLightTexturesLib.init());

const { Fn, float, vec2, vec3, normalWorld, uniform, Loop, If, texture, textureLoad, ivec2, max, sin, cos, sqrt } = T;

const MAP = 2048;
/** How many times each pixel looks into a shadow map: first for what's in the way, then for the soft
 * edge. Most of the live picture's cost, so only the strongest light, the first, gets them all. */
export function setShadowQuality(blocker: number, filter: number) {
  areaShadows.forEach((s, k) => { s.blocker.value = Math.ceil(blocker * (k ? 0.55 : 1)); s.filter.value = Math.ceil(filter * (k ? 0.55 : 1)); });
}

/** Every shadow in the scene, so the live view can refine them all while the picture is still. */
export const areaShadows: AreaShadow[] = [];

const GOLDEN = 2.399963229728653;

class AreaShadow extends (THREE as any).LightShadow {
  blocker = uniform(8, 'int');
  filter = uniform(12, 'int');
  tanHalf = uniform(1);
  near = uniform(0.1);
  far = uniform(10);
  /** The nearest thing to the light that can throw a shadow on the subject. */
  closest = uniform(0.1);
  size = uniform(new THREE.Vector2(1, 1));
  /** 0 while the light is off: no map is drawn or read. */
  on = uniform(1);
  /** Turns the map's own axes to the world's, and the light's width from corner to corner, in meters. */
  axes = uniform(new THREE.Matrix3());
  across = uniform(0.1);
  /** What the shadows are drawn finely for. */
  subject = new THREE.Sphere(new THREE.Vector3(), 0.15);
  /** How far from the subject something can stand and still shade it, in meters. */
  around = 0.2;
  /** How far behind the subject its shadow can still land, in meters. */
  reach = 0.7;
  isSpotLightShadow = true;
  /** Where on the light the map is drawn from, -0.5 to 0.5. Averaging many points gives the exact soft shadow. */
  point = new THREE.Vector2();
  /** 1: guess the soft edge from one map (moving). Near 0: draw it sharp and let averaging soften it. */
  softness = 1;

  constructor() {
    super(new THREE.PerspectiveCamera(30, 1, 0.1, 10));
    (this as any).autoUpdate = false; (this as any).needsUpdate = true;   // the live view says when
    areaShadows.push(this);
  }

  updateMatrices(light: THREE.RectAreaLight) {
    const cam = (this as any).camera as THREE.PerspectiveCamera;
    cam.position.set(this.point.x * light.width, this.point.y * light.height, 0).applyMatrix4(light.matrixWorld);
    const d = cam.position.distanceTo(this.subject.center);
    const r = this.subject.radius;
    // Wide enough for the subject plus the area light's own spread.
    const fov = 2 * Math.asin(Math.min(0.95, r / d)) * THREE.MathUtils.RAD2DEG;
    cam.fov = fov; cam.aspect = 1;
    cam.near = Math.max(0.03, d - r - this.around);
    cam.far = d + r + this.reach;
    // Keep the map's axes lined up with the light's, so its width and height map straight to u and v.
    const m = new THREE.Matrix4().extractRotation(light.matrixWorld);
    cam.up.set(0, 1, 0).applyMatrix4(m);
    cam.lookAt(this.subject.center);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    (this as any)._updateMatrix(cam, (this as any).matrix, (this as any)._frustum);
    this.tanHalf.value = Math.tan(THREE.MathUtils.degToRad(fov) / 2);
    this.near.value = this.closest.value = cam.near;
    this.far.value = cam.far;
    // About a twentieth of a millimeter at the subject, whatever range of depth the map covers.
    (this as any).bias = -Math.max(0.00005, r * 0.00022) * (cam.far * cam.near) / ((cam.far - cam.near) * d * d);
    this.size.value.set(light.width, light.height).multiplyScalar(this.softness);
    this.axes.value.setFromMatrix4(cam.matrixWorld);
    this.across.value = Math.hypot(light.width, light.height);
  }
}

function softShadowFilter(shadow: AreaShadow) {
  return ({ depthTexture, shadowCoord }: any) => Fn(() => {
    const linear = (z: any) => shadow.far.mul(shadow.near).div(shadow.far.sub(z.mul(shadow.far.sub(shadow.near))));
    const receiver = linear(shadowCoord.z).toVar();
    const res = vec2(textureSizeOf(depthTexture));
    const turn = pixelNoise(3).mul(6.2831853).toVar();
    const shift = pixelNoise(4).toVar();
    // A light sample at offset s on the light lands on the map s * (1/blocker - 1/receiver) away.
    const spread = (blocker: any) => float(1).div(blocker).sub(float(1).div(receiver)).max(0).div(shadow.tanHalf.mul(2));
    const point = (i: any, n: any) => {
      const r = sqrt(float(i).add(shift).div(float(n)));
      const a = float(i).mul(GOLDEN).add(turn);
      return vec2(cos(a), sin(a)).mul(r).mul(shadow.size).mul(0.56);
    };
    const wide = spread(shadow.closest).toVar();
    const sum = float(0).toVar();
    const hits = float(0).toVar();
    // A surface turned away from the whole light gets nothing from it, shadow or not. That's half of
    // all pixels, so don't look anything up for them.
    const toLight = shadow.axes.mul(vec3(shadowCoord.xy.sub(0.5).mul(vec2(2, -2)).mul(shadow.tanHalf), -1)).negate();
    const sees = shadow.on.greaterThan(0).and(normalWorld.dot(toLight).greaterThan(shadow.across.div(receiver).add(0.03).negate()));
    If(sees, () => Loop({ start: 0, end: shadow.blocker, type: 'int', condition: '<' }, ({ i }: any) => {
      const at = shadowCoord.xy.add(point(i, shadow.blocker).mul(vec2(1, -1)).mul(wide)).clamp(0.0005, 0.9995);
      const z = textureLoad(depthTexture, ivec2(at.mul(res))).x.toVar();
      If(z.lessThan(shadowCoord.z), () => { sum.addAssign(linear(z)); hits.addAssign(1); });
    }));
    const lit = float(1).toVar();
    // If everything it looked at was in the way, it's dark.
    If(hits.greaterThan(float(shadow.blocker).sub(0.5)), () => { lit.assign(0); }).ElseIf(hits.greaterThan(0), () => {
      const blocker = sum.div(hits).toVar();
      const reach = max(spread(blocker), float(0.6).div(res.x).div(shadow.size.x.min(shadow.size.y))).toVar();
      const total = float(0).toVar();
      Loop({ start: 0, end: shadow.filter, type: 'int', condition: '<' }, ({ i }: any) => {
        const at = shadowCoord.xy.add(point(i, shadow.filter).mul(vec2(1, -1)).mul(reach));
        total.addAssign(texture(depthTexture, at).compare(shadowCoord.z).x);
      });
      lit.assign(total.div(float(shadow.filter)));
    });
    return lit;
  })();
}

const textureSizeOf = (t: any) => T.textureSize(T.texture(t), 0);

export interface AreaLightSpec {
  name: string;
  position: [number, number, number];
  target: [number, number, number];
  width: number;
  height: number;
  color: THREE.ColorRepresentation;
  /** Brightness of the light's surface, in the scene's own units. */
  intensity: number;
  castShadow?: boolean;
}

export type AreaLight = THREE.RectAreaLight & { shadow: AreaShadow; surface: THREE.Mesh; /** Color times brightness, as the camera sees it. */ shown: { value: THREE.Color } };

export function areaLight(spec: AreaLightSpec): AreaLight {
  const light = new THREE.RectAreaLight(spec.color, spec.intensity, spec.width, spec.height) as AreaLight;
  light.name = spec.name;
  light.position.set(...spec.position);
  light.lookAt(...spec.target);
  const shadow = new AreaShadow();
  (shadow as any).mapSize.set(MAP, MAP);
  (shadow as any).bias = -0.00002;
  (shadow as any).normalBias = 0.0003;
  (shadow as any).filterNode = softShadowFilter(shadow);
  light.shadow = shadow;
  light.castShadow = spec.castShadow !== false;

  // What the camera sees. Photo mode sees the light itself instead, so this is hidden there.
  // Like the light, it shines one way: a light looks along its own -Z, so that's the plane's back.
  const mat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide });
  light.shown = T.uniform(light.color.clone().multiplyScalar(light.intensity));
  mat.colorNode = light.shown as any;
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(spec.width, spec.height), mat);
  surface.name = `${spec.name} surface`;
  surface.position.copy(light.position);
  surface.quaternion.copy(light.quaternion);
  surface.userData.liveOnly = true;
  light.surface = surface;
  return light;
}
