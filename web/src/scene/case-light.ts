// The LED strip inside the printer, under the top front rail. The printer's config has one
// ([output_pin caselight], on at full power). Where it sits, its length and its color are guesses
// until there are photos.
import * as THREE from 'three/webgpu';
import { areaLight, type AreaLight } from './lights';
import { stripBetween } from './strip';

const COLOR = new THREE.Color('#fff6ec');
/** Meters, on the 330 mm printer it was made for. */
const WIDTH = 0.40;

export class CaseLight {
  readonly light: AreaLight;
  /** How bright the strip's surface is at full power, in the scene's own units. */
  bright = 230;
  /** False: dark, whatever the firmware says. */
  on = true;
  /** False: the printer is switched off. */
  powered = true;
  /** What the printer's pin is set to, 0 to 1. Lit when the simulator doesn't say, to see by. */
  level = 1;

  constructor(casters: number) {
    // Meters, in the printer's own frame with Y up: behind the rail, turned to the middle of the bed.
    this.light = areaLight({ name: 'case light', position: [0.167, 0.4295, 0.0125], target: [0.167, 0.06, -0.15], width: WIDTH, height: 0.008, color: COLOR, intensity: 1 });
    (this.light.shadow.camera as THREE.Camera).layers.set(casters);
    this.light.shadow.around = 1;
  }

  /** Hangs it in a printer whose top is at `top`, between its corner posts. `root` is in meters with Y up, `corners` in millimeters. */
  attach(root: THREE.Object3D, top: number, corners: { at: readonly number[] }[]) {
    const { x, width } = stripBetween(corners);
    this.light.width = width; this.light.surface.scale.x = width / WIDTH;
    for (const o of [this.light, this.light.surface]) { o.position.x = x; o.position.y = top - 0.0294; }
    root.add(this.light, this.light.surface);
  }

  /** True if its brightness changed. */
  update() {
    const k = this.on && this.powered ? this.level : 0;
    if (this.light.intensity === k * this.bright) return false;
    this.light.intensity = k * this.bright; this.light.shadow.on.value = k > 0 ? 1 : 0;
    this.light.shown.value.copy(COLOR).multiplyScalar(Math.max(this.light.intensity, 0.02));
    return true;
  }

  /** Draws its shadows for the part of the inside the camera looks at. */
  aim(at: THREE.Vector3, radius: number) {
    const s = this.light.shadow, from = this.light.getWorldPosition(this.from), d = from.distanceTo(at);
    s.subject.center.copy(at); s.subject.radius = Math.min(radius, d * 0.9); s.reach = 0.6;
  }
  private from = new THREE.Vector3();
}
