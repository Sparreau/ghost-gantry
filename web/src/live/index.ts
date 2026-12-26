// The live link. Typical use:
//
//   const live = new LiveClient({
//     onBeads: (b) => beads.append(b.bytes, b.first),
//     onClear: () => beads.clear(),
//     onTool: (n, tool) => { if (tool) beads.setToolColor(n, tool.color); },
//   });
//   live.connect();
//   function draw(ms) {
//     const state = live.sample(ms / 1000);
//     if (state) { rig.update(state, { step: live.playback.step, camera }); beads.setVisibleCount(live.beadsToShow(state)); }
//   }
//
// live.playback: live(), pause(), play(), setSpeed(0.1), seek(t), nudge(0.01), state.
// A slider calls seek(t) as it moves. The bead renderer paces its own work after a jump in a huge print.
// Draw `state.laying` up to the nozzle as well.
export * from './bead-feed.ts';
export * from './client.ts';
export * from './history.ts';
export * from './playback.ts';
export * from './protocol.ts';
export * from './source.ts';
