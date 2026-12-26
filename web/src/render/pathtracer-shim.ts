// three.js r188 moved the step that writes a shader's helper functions into NodeBuilder.addCode().
// three-gpu-pathtracer 0.0.31 came out before that and doesn't pass the step on to the shader it's
// building, so every node material fails with "unresolved call target". This passes it on.
// Remove when three-gpu-pathtracer supports r188.
import * as THREE from 'three/webgpu';

const proto = (THREE as any).NodeBuilder.prototype;
if (typeof proto.addCode === 'function' && !proto.addCode.forwards) {
  const original = proto.addCode;
  proto.addCode = function (node: any) {
    if (this.kernelBuilder && this.currentFunctionNode === null) return this.kernelBuilder.addCode(node);
    return original.call(this, node);
  };
  proto.addCode.forwards = true;
}

/**
 * Stops a path tracer from packing its textures again for every frame. It draws a clone of each one
 * into its atlas, and cloning tells three.js that the original has changed. So it packed them again,
 * and again: over half a second of the processor's time a frame, with a longer list each time.
 */
export function packTexturesOnce(tracer: any) {
  const atlas = tracer._shadingModel?.textureAtlas, proto = atlas && Object.getPrototypeOf(atlas), original = proto?._renderTextures;
  if (!original) throw new Error('three-gpu-pathtracer changed: photo mode would pack its textures for every frame');
  if (original.once) return;
  proto._renderTextures = function (renderer: any, textures: THREE.Texture[], placements: any) {
    const versions = textures.map((t) => t.source.version);
    original.call(this, renderer, textures, placements);
    textures.forEach((t, i) => { (t.source as { version: number }).version = versions[i]; });
  };
  proto._renderTextures.once = true;
}

/**
 * Makes a path tracer store vertex colors as full floats. It uses half floats, which can't hold the
 * whole numbers our materials pack into them.
 */
export function keepFullColors(tracer: any) {
  const data = tracer._bvhData && Object.getPrototypeOf(tracer._bvhData);
  const original = data?.updateUvAttributesFromScene;
  if (!original) throw new Error('three-gpu-pathtracer changed: vertex colors would lose precision in photo mode');
  if (original.full) return;
  data.updateUvAttributesFromScene = function () {
    original.call(this);
    if (this.attributes.color) this.attributes.color = 'vec4f';
  };
  data.updateUvAttributesFromScene.full = true;
}
