// A quick look: a whole print, worked out in minutes, shown and scrubbed through as if it were live.
// docs/architecture.md, "Quick look", describes the files.
//
//   const { results, making } = await quickLooks('voron-24');      // what there is
//   const name = await makeQuickLook('voron-24', file, file.name, { onStage });   // or a new one; `cancelQuickLook()` stops it
//
//   const look = new QuickLook({ printer: 'voron-24', name,
//     onHello, onBeads, onClear, onTool, onMix, onStatus, onError,  // the same as LiveClient's
//     onInfo: (info) => { ... } });                                 // progress, notes, skipped, stopped, older
//   look.connect();                                                 // and look.close()
//
// Both are a `PrintSource`, so the drawing loop is the same for either: sample(now), beadsToShow(state),
// playback, history.sample(t). `playback.live()` goes to the end; any speed works, such as setSpeed(600).
// look.marks() places skipped stretches and problems on the slider, and look.layerAt(t) names the layer.
// Fans, lights and displays aren't in the file, so the state has none.
export * from './format.ts';
export * from './quick-look.ts';
export * from './starter.ts';
export { Timeline } from './timeline.ts';
