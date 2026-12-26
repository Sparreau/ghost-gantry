// The moving printer. Typical use:
//
//   const rig = new Rig(structure);            // structure.json
//   rig.attachModel(gltf.scene);               // after giving out materials; optional
//   scene.add(rig.root);
//   live.onHello: rig.hello(hello)
//   each frame: const s = live.sample(ms / 1000); if (s) rig.update(s, { step: live.playback.step, camera });
export { Rig, plainMaterials, type Finish, type RigOptions, type RigView } from './three/rig.ts';
export { voron24 } from './standin/voron24.ts';
export { voron24Model } from './standin/model.ts';
export type { HeatStyle } from './three/parts.ts';
export { Kinematics, type BeltState, type MotionState } from './kinematics.ts';
export * from './structure.ts';
