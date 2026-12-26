// The toolhead's own LEDs, shining the colors the simulated firmware sends them: the ones beside the
// nozzle light the print, and one glows behind the logo.
import * as THREE from 'three/webgpu';
import { T } from '../tsl';
import type { Rig } from '../rig/index.ts';
import type { RGBW } from '../live/protocol.ts';

/** Every shadow map drawn from an LED, so the live view can redraw them when parts move. */
export const ledShadows: THREE.LightShadow[] = [];

export class ToolheadLights {
  private spots: { light: THREE.SpotLight; from: { color: THREE.Color } }[] = [];
  private logo: { color: THREE.Color } | null = null;
  /** What the printers' own config sends the LEDs during a print, for a print that doesn't say. */
  printing: Record<string, RGBW[]> = {};
  /** Brightness of the nozzle LEDs and of the logo, in the scene's own units. */
  readonly bright = { nozzle: 0.0034, logo: 3.2 };

  /** `glow` is the logo's window. `casters` is the layer shadow cameras see. */
  constructor(rig: Rig, private glow: THREE.Material, private casters: number) { this.attach(rig); }

  /** Moves the lights to a toolhead. The same lights, because new ones would mean compiling every material again. */
  attach(rig: Rig) {
    const old = this.spots.map((s) => s.light); this.spots = []; this.logo = null; this.printing = {};
    const n = rig.structure.nozzle, nozzle = new THREE.Vector3(...n.at);
    for (const l of rig.lights) {
      if (l.light.body !== n.body) continue;
      const at = new THREE.Vector3(...l.light.center);
      const inLogo = Math.abs(at.x - nozzle.x) < 7; (this.printing[l.light.stream] ??= [])[l.light.index ?? 0] = inLogo ? [255, 0, 0, 0] : [204, 204, 204, 255];
      if (inLogo) { this.logo = l; continue; }   // the middle one is the logo's
      const light = old.shift() ?? this.make();
      const aim = nozzle.clone().setZ(nozzle.z - 4).sub(at).normalize();
      light.position.copy(at).addScaledVector(aim, 6.5);   // just outside its own holder
      light.target.position.copy(nozzle);
      rig.bodies.get(n.body)!.add(light, light.target); this.spots.push({ light, from: l });
    }
  }

  private make() {
    const light = new THREE.SpotLight('#ffffff', 1, 0.5, THREE.MathUtils.degToRad(58), 0.7, 2);
    light.name = 'nozzle LED';
    // three.js stops brightening surfaces nearer than 100 mm to a light, and these are 26 mm away.
    const from = T.uniform(new THREE.Vector3()).onRenderUpdate((_: any, self: any) => { self.value.setFromMatrixPosition(light.matrixWorld); });
    (light as any).colorNode = T.Fn((_: any, builder: any) => {
      const here = builder.context.positionWorld ?? T.positionWorld;
      const d2 = here.sub(from).lengthSq().max(1e-5).toVar();
      return T.vec3(d2.max(0.01).div(d2));
    });
    light.castShadow = true;
    const s = light.shadow as any;
    s.mapSize.set(512, 512); s.camera.near = 0.001; s.camera.far = 0.5; s.bias = -0.0004; s.normalBias = 0.0001; s.radius = 2;
    s.camera.layers.set(this.casters);
    s.autoUpdate = false; s.needsUpdate = true;
    ledShadows.push(light.shadow);
    (light as any).radius = 0.0015;   // photo mode: an LED isn't a point
    return light;
  }

  /** False: dark, whatever the firmware says. */
  on = true;
  /** Takes over the LEDs' colors of this moment. True if they changed. */
  update() {
    let changed = false;
    const put = (to: THREE.Color, from: THREE.Color) => { if (!this.on) from = DARK; if (!to.equals(from)) { to.copy(from); changed = true; } };
    for (const { light, from } of this.spots) { put(light.color, from.color); light.intensity = this.bright.nozzle; }
    const { glow, level } = this.glow.userData;
    if (this.logo) put(glow.value, this.logo.color);
    level.value = this.bright.logo;
    return changed;
  }
}
const DARK = new THREE.Color(0);
