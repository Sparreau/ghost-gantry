import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LiveView, PRESETS, type Quality } from '../render/live';
import { Fit } from './fit';
import { PhotoMode } from '../render/photo';
import { Warmup } from '../render/warmup';
import { outputSettings, look, overlay } from '../render/develop';
import { frameSeed } from '../materials/noise';
import { printSettings } from '../materials/printed';
import { MaterialSet } from '../materials/assign';
import { setFrame } from '../materials/library';
import { MOODS, Room } from '../scene/room';
import { inside } from '../scene/inside';
import { CaseLight } from '../scene/case-light';
import { SPOOL_RED } from '../scene/bench-spool';
import { ToolheadLights } from '../scene/toolhead-lights';
import { LivePrint } from '../scene/live-print';
import { deviceLimits } from '../beads/index.ts';
import { LiveClient, type LiveState } from '../live/index.ts';
import { QuickLook, cancelQuickLook, makeQuickLook, quickLookJob, quickLooks, type Job as QuickJob, type QuickIndex } from '../quicklook/index.ts';
import type { Part } from '../model/types';
import { CASTERS } from './batches';
import { Enclosure, type EnclosureState } from './enclosure';
import { Outline } from './outline';
import { PartTools, planExplosion } from './parts';
import { StayInside } from './stay-inside';
import { Printer } from './printer';
import { Builds, nameOf, own } from './builds';
import { Hands } from './hands';
import { Readings } from './readings';
import { Compare, type CompareView } from '../compare/index.ts';
import { ComparePanel } from '../compare/panel';
import { NoModels } from '../model/load';
import { NOTHING, PRINTERS, diskTrouble, fileStart, jobInfo, modelsCommand, printFile, printerUrl, restartKlipper, startCommand, stopPrint, whatItDoes, type Doing, type JobInfo, type SimPrinter } from './printers';
import { offMiddle, VIEWS, viewsOf, type View } from './views';
import { Ui, type Look } from '../ui/ui';
import { Sound } from '../sound/sound';

const remember = <T,>(key: string, fallback: T): T => { try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? '{}') }; } catch { return fallback; } };

export async function start(onProgress: (text: string) => void = () => {}) {
  const q = new URLSearchParams(location.search);
  let which: SimPrinter = PRINTERS.find((p) => p.id === (q.get('printer') ?? localStorage.getItem('printer'))) ?? PRINTERS[0];
  const askedFor = which.id;

  // The bench reads more textures than WebGPU promises everywhere; any desktop graphics card has room.
  const adapter = await (navigator as any).gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('this browser has no WebGPU. Use Chrome or Edge with hardware acceleration on.');
  const requiredLimits = { ...deviceLimits(adapter), maxSampledTexturesPerShaderStage: Math.min(32, adapter.limits.maxSampledTexturesPerShaderStage) };
  const renderer = new THREE.WebGPURenderer({ antialias: false, powerPreference: 'high-performance', requiredLimits, trackTimestamp: q.has('timing') } as any);
  const camera = new THREE.PerspectiveCamera(26, 1, 0.02, 12);
  const asked = (q.get('q') as Quality) ?? (localStorage.getItem('quality') as Quality), quality: Quality = PRESETS[asked] ? asked : 'high';
  const heard = remember('sound', { on: false, volume: 0.6 }), sound = new Sound(heard.volume);
  const pixels = (v: Quality) => (q.has('pixels') ? Number(q.get('pixels')) : PRESETS[v].pixels) * 1e6;
  const fit = new Fit(window, renderer, camera, pixels(quality));
  outputSettings(renderer);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  document.querySelector('#view')!.append(renderer.domElement);
  await renderer.init();

  const scene = new THREE.Scene();
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.08;
  controls.minDistance = 0.03; controls.maxDistance = 2.3; controls.maxPolarAngle = Math.PI * 0.62;
  new StayInside(camera.position, controls);

  onProgress('Loading the workshop');
  const room = new Room(CASTERS);
  let looks: Look = remember(`look:${which.id}`, which.look);
  const materials = new MaterialSet(looks); setFrame(looks.frame);
  const [, first] = await Promise.all([room.load(), Printer.load(which.structure, materials, onProgress, which).catch((e) => { if (e instanceof NoModels) Object.assign(e, { printer: which.id, mainsail: which.mainsail }); throw e; })]);
  scene.add(room.root); scene.background = room.beyond;

  // The printer on the bench, and everything made for it. `mount` puts another in its place.
  let printer = first, { rig, batches, parts } = first, spot = first.bounds, enclosure: Enclosure, tools: PartTools;
  let marked: Part[] = [], toolheadParts: Part[] = [], inHead = new Set<Part>();
  let indexed: Promise<unknown> = Promise.resolve();
  const corner = new THREE.Vector3();
  // It stands with its frame in the middle. Tipped onto its back it rests on whatever sticks out furthest.
  const stand = (tip: number) => {
    const a = (-Math.PI / 2) * tip, c = Math.cos(a), s = Math.sin(a);
    let low = Infinity;
    for (let i = 0; i < 8; i++) { corner.set(0, i & 2 ? spot.max.y : spot.min.y, i & 4 ? spot.max.z : spot.min.z); low = Math.min(low, corner.y * c - corner.z * s); }
    printer.root.rotation.x = a;
    printer.root.position.set(-0.167, -low, THREE.MathUtils.lerp(0.207, 0.10, tip));
    printer.root.updateMatrixWorld(true);
  };
  stand(0); printer.enter(scene);

  const leds = new ToolheadLights(rig, materials.diffuser, CASTERS), caseLight = new CaseLight(CASTERS);
  caseLight.attach(rig.root, spot.max.y, printer.structure.corners); caseLight.update();
  for (const l of Object.values(room.lights)) (l.shadow.camera as THREE.Camera).layers.set(CASTERS);

  onProgress('Lighting');
  const print = new LivePrint(renderer, rig.axes, room.lights.window);
  materials.plate.receivedShadowNode = print.beads.shadowFor() as any;
  print.relight();
  /** The printer's inside, for the light its own body keeps out. */
  const within = new THREE.Box3();
  const showInside = () => {
    const c = printer.structure.corners, mean = (k: number) => c.reduce((n, p) => n + p.at[k], 0) / c.length;
    const half = Math.max(...c.map((p) => p.at[0])) - mean(0) - 20;
    within.min.set(mean(0) - half, mean(1) - half, -25); within.max.set(mean(0) + half, mean(1) + half, spot.max.y * 1000 - 20);
    inside.set(rig.axes.matrixWorld, within, { frame: 1 - apart.printer, panels: enclosure.clear });
  };
  // The shade on the walls is worked out again once the printer's outline has changed and come to rest.
  let shadeDue = Infinity, shadeZ = 0;
  const reshade = () => { shadeDue = performance.now() / 1000 + 0.2; };
  const shadeAll = () => { shadeDue = Infinity; room.shade.begin(); room.shade.update(renderer, scene, Infinity); };
  const shadeSome = (now: number, dt: number, z: number) => {
    if (Math.abs(z - shadeZ) > 40 && shadeDue === Infinity && !room.shade.busy) { shadeZ = z; shadeDue = now + 1.5; }
    if (now > shadeDue) { shadeDue = Infinity; shadeZ = z; room.shade.begin(); }
    return room.shade.update(renderer, scene, 1, dt);
  };
  // What the printer reflects: the room around it, but not itself.
  const lookout = new THREE.Vector3(0, 0.30, 0.02);
  const relight = () => { shadeAll(); print.relight(); room.capture(renderer, scene, lookout, printer.all); };

  // A part is left out while its panel is off, or while others cover it completely.
  const gone = new Set<Part>(), covered = new Set<Part>();
  const showPart = (part: Part) => {
    const hidden = gone.has(part) || covered.has(part);
    if (hidden === tools.hidden.has(part)) return;
    if (hidden) tools.hidden.add(part); else tools.hidden.delete(part);
    for (const m of part.meshes) batches.setHidden(m, hidden);
  };
  let coverKey = '';
  /** What the view made see-through, to put back on leaving. */
  const through = new Set<Part>();
  /** The converter marks parts nobody can see: some ever, some while the panels are on. */
  const skipCovered = () => {
    const clear = new Set([...tools.ghosts].map((p) => printer.bodyOf.get(p)!)), shut = enclosure.shut && !apart.toolhead;
    const key = `${apart.printer > 0} ${apart.toolhead > 0} ${shut} ${[...clear]}`; if (key === coverKey) return; coverKey = key;
    for (const p of marked) {
      const open = apart.printer > 0 || (apart.toolhead > 0 && inHead.has(p)) || clear.has(printer.bodyOf.get(p)!);
      if (!open && (p.hidden === 'always' || shut)) covered.add(p); else covered.delete(p);
      showPart(p);
    }
  };
  const outline = new Outline(renderer, camera);
  overlay.live = (picture) => outline.over(picture);
  const live = new LiveView(renderer, scene, camera, quality);
  fit.changed = () => live.disturb();
  live.prepare = (density, still) => { print.newFrame(); return tools.detail(density, still); };
  const photo = new PhotoMode(renderer, scene, camera, live);
  let mode: 'live' | 'photo' = 'live', link: LiveClient, state: LiveState | null = null;
  /** A print worked out ahead of time, shown in place of what the simulator does. */
  let quick: QuickLook | null = null;
  const source = () => quick ?? link;
  /** While another printer is being put in place. */
  let paused = false;

  // ----- Taking apart -----
  const apart = { printer: 0, toolhead: 0 };
  const shift = new THREE.Matrix4();
  const takeApart = (scope: View['scope'], k: number, stepBack = true) => {
    if (apart[scope] === k) return;
    // Parts spread out, so step back to keep them in the picture.
    const back = (k: number) => 1 + (scope === 'toolhead' ? 0.75 : 0.2) * k, step = back(k) / back(apart[scope]);
    if (stepBack) camera.position.sub(controls.target).multiplyScalar(step).add(controls.target); aimed = true;
    apart[scope] = k;
    if (scope === 'printer') enclosure.setApart(k);
    else for (const p of toolheadParts) for (const m of p.meshes) batches.move(m, k ? shift.makeTranslation(p.explode.x * k, p.explode.y * k, p.explode.z * k) : null);
    outline.invalidate(); live.disturb(true); if (scope === 'printer') reshade();
  };

  // ----- Camera -----
  // Focus on whatever is in the middle of the picture. The lens opens up as you move back, about
  // like a photographer would, so close-ups keep the part itself sharp.
  let focusAt = 0.4;
  const refocus = (now = false) => {
    camera.updateMatrixWorld();   // a jump to a view hasn't been drawn yet
    const hit = tools.pick(0, 0), reach = camera.position.distanceTo(controls.target);
    focusAt = hit && hit.distance < reach * 1.6 && hit.distance > reach * 0.5 ? hit.distance : reach;
    if (now) pullFocus(1);
    camera.near = THREE.MathUtils.clamp(reach * 0.12, 0.004, 0.05); camera.updateProjectionMatrix();
  };
  /** Moves the focus part of the way there, as a camera's motor would. */
  const pullFocus = (share: number) => {
    const f = live.focus.value, next = Math.abs(focusAt / f - 1) < 0.002 ? focusAt : f * Math.pow(focusAt / f, share);
    if (next === f && share < 1) return;
    live.focus.value = next;
    // Parts spread out in depth need a deeper focus.
    live.aperture.value = THREE.MathUtils.clamp(next * 0.0062, 0.00022, 0.0036) * (1 - 0.8 * Math.max(apart.printer, apart.toolhead));
    live.disturb();
  };

  let views = viewsOf(!!printer.changer), view = views.printer, aimed = true;
  /** How you left the panels. A view may take them off; the next one, or backing away, puts them back. */
  let box0: EnclosureState = 'closed';
  /** The body the camera rides on, and where it was. */
  let ride: THREE.Object3D | null = null;
  const rode = new THREE.Vector3(), rides = new THREE.Vector3();
  /** The printer's axes once it stands as the view wants it, so standing up doesn't carry the camera off. */
  const standing = new THREE.Matrix4();
  const seatOf = (o: THREE.Object3D, out: THREE.Vector3) => out.setFromMatrixPosition(o.matrix).applyMatrix4(standing);
  /** Has the camera ride on what this part moves with. */
  const follow = (p: Part) => { ride = rig.bodies.get(printer.bodyOf.get(p)!) ?? null; if (ride) seatOf(ride, rode); };
  /** The camera stays this side of the wall behind you, m. */
  const BACK = 2.75;
  /** Camera and target of a view, in the room, with the printer standing as the view wants it. */
  const place = (v: View) => {
    const { from, target, wide = 0 } = camera.aspect < 1 && v.tall ? v.tall : v;
    const was = enclosure.tipped;
    stand(v.tipped ? 1 : 0); standing.copy(rig.axes.matrixWorld);
    const m = new THREE.Matrix4().multiplyMatrices(rig.axes.matrixWorld, v.on ? rig.bodies.get(v.on)!.matrix : new THREE.Matrix4());
    m.multiply(new THREE.Matrix4().makeTranslation(...offMiddle(printer.structure.corners)));
    const at = { from: new THREE.Vector3(...from).applyMatrix4(m), target: new THREE.Vector3(...target).applyMatrix4(m) }, away = at.from.clone().sub(at.target);
    if (camera.aspect < wide) at.from.copy(at.target).addScaledVector(away, Math.max(1, Math.min(wide / camera.aspect, away.z > 0 ? (BACK - at.target.z) / away.z : Infinity)));
    controls.maxDistance = Math.max(2.3, at.from.distanceTo(at.target) + 0.01);
    stand(was);
    return at;
  };
  /** Where the view put the camera, if that depends on the window's shape. */
  let seat: THREE.Vector3 | null = null;
  const redraw = fit.changed;
  fit.changed = () => { redraw(); if (seat && camera.position.distanceTo(seat) < 1e-3) { const { from, target } = place(view); seat = from; camera.position.copy(from); controls.target.copy(target); controls.update(); refocus(true); } };
  const goTo = (id: string, jump = false) => {
    const v = views[id]; if (!v) return;
    if (v.scope !== view.scope || !!v.tipped !== !!view.tipped) { takeApart('printer', 0, false); takeApart('toolhead', 0, false); ui.showApart(0); }
    for (const p of through) tools.setGhost(p, false); through.clear();
    if (v.through) for (const p of parts) if (v.through.test(p.name) && !tools.ghosts.has(p)) { tools.setGhost(p, true); through.add(p); }
    if (view !== v && (v.note || view.note)) ui.say(v.note ?? null);
    view = v;
    const box = v.enclosure === 'closed' ? box0 : v.enclosure;
    enclosure.set(box, !!v.tipped); ui.markEnclosure(box);
    if (jump) { enclosure.jump(); stand(enclosure.tipped); showPanels(); reshade(); }
    const { from, target } = place(v);
    ride = v.on ? rig.bodies.get(v.on)! : null; if (ride) seatOf(ride, rode); seat = v.wide ? from : null;
    if (jump) { tools.stop(); camera.position.copy(from); controls.target.copy(target); controls.update(); room.makeWay(camera.position); refocus(true); live.disturb(true); }
    else tools.fly(from, target, v.tipped ? 1300 : 1000);
    ui.markView(id);
  };
  /** Shadows are drawn finely for what the camera looks at. */
  const subjects = Object.values(room.lights).map((l) => l.shadow);
  const frameShadows = () => {
    const reach = camera.position.distanceTo(controls.target), r = THREE.MathUtils.clamp(reach * 0.45, 0.16, 0.50) + 0.1 * Math.max(apart.printer, apart.toolhead);
    const s = subjects[0].subject, at = controls.target;
    if (s.center.distanceTo(at) < s.radius * 0.12 && Math.abs(r / s.radius - 1) < 0.12) return;
    for (const l of subjects) { l.subject.center.copy(at); l.subject.radius = r; l.around = Math.max(0.12, 0.62 - r); }
    caseLight.aim(at, r);
    live.disturb('all');
  };
  const showPanels = () => { (materials.clear.userData.shown as { value: number }).value = enclosure.clear; };

  let readings: Readings;
  const mount = (next: Printer) => {
    const old = printer, again = next !== old;
    printer = next; ({ rig, batches, parts } = next); spot = next.bounds;
    if (next.missing.length) console.warn('Not in the model:', next.missing);
    gone.clear(); covered.clear(); through.clear(); coverKey = '';
    apart.printer = apart.toolhead = 0;
    readings = new Readings(next);
    const box = enclosure;
    enclosure = new Enclosure(next.own, batches);
    enclosure.hide = (part, hidden) => { if (hidden) gone.add(part); else gone.delete(part); showPart(part); };
    for (const d of rig.displays) {
      const mm = new THREE.Box3().setFromBufferAttribute(d.mesh.geometry.attributes.position as THREE.BufferAttribute).getCenter(new THREE.Vector3()).add(d.mesh.position);
      enclosure.attach(d.mesh, new THREE.Vector3(mm.x / 1000, mm.z / 1000, -mm.y / 1000));
    }
    tools = new PartTools(parts, camera, controls, batches);
    tools.onscene = () => { outline.invalidate(); live.disturb(true); };
    tools.onchange = () => {
      outline.set(tools.hovered, tools.chosen);
      ui.showCard(tools.chosen); ui.showGhosts(tools.ghosts.size);
      live.retouch();
    };
    marked = parts.filter((p) => p.hidden);
    toolheadParts = parts.filter((p) => /toolhead/.test(p.group.split('/')[0]) || printer.bodyOf.get(p) === 'toolhead');
    inHead = new Set(toolheadParts);
    const headBox = new THREE.Box3(); for (const p of toolheadParts) headBox.union(new THREE.Box3().setFromCenterAndSize(p.center, p.size));
    planExplosion(toolheadParts, headBox);
    if (again) {
      // The same view of the new one: doors, tipping and the body the camera rides on.
      enclosure.set(box!.state, box!.tipped > 0.5); enclosure.jump();
      stand(0); next.enter(scene); stand(enclosure.tipped); standing.copy(rig.axes.matrixWorld);
      print.moveTo(rig.axes); leds.attach(rig); caseLight.attach(rig.root, spot.max.y, printer.structure.corners);
      const hello = source()?.hello; if (hello) rig.hello(hello);
      if (state) { rig.update(state, { step: 0, camera }); next.changer?.update(state.changer, state.motors, state.leds); }
      // A view of what the other one doesn't have would show an empty bench.
      const at = Object.keys(views).find((id) => views[id] === view)!, beside = !!next.changer !== (views !== VIEWS); views = viewsOf(!!next.changer); ui.showViews(views);
      if (beside && (at === 'printer' || !views[at])) goTo('printer', true); else view = views[at];
      ride = view.on ? rig.bodies.get(view.on)! : null; if (ride) seatOf(ride, rode);
      outline.set(null, null); ui.showCard(null); ui.showGhosts(0); ui.showApart(0);
      old.dispose(); reshade();
    }
    printer.root.updateMatrixWorld(true); outline.invalidate();
    indexed = tools.index().then(() => { if (printer === next) refocus(!again); });
  };

  // ----- Which parts it's made of -----
  /** The build in the picture, the one the simulator runs (null: none of the catalog's), and the swaps it reports. */
  let builds: Builds | null = null, pictured = 'real', fitted: string | null = 'real', swapped: Record<string, string | null> = {};
  let fitting: Promise<void> | null = null, wanted = 'real';
  /** For the printer that's shown. Another printer gets its own. */
  let hands!: Hands;
  const sayParts = () => ui.showParts({
    design: !!which.design,
    builds, pictured, fitted, swapped, live: link?.status === 'live', can: !!link?.hello?.controls.includes('swap_part'),
    busy: fitting ? wanted : null, hands: { busy: hands.busy, waiting: hands.waiting && hands.job === 'parts', refused: hands.refused?.what === 'parts' ? hands.refused.why : null }, model: (id) => builds?.model(id, which.structure) ?? null,
  });
  /** Whose build is in the picture. Another printer may be a different machine altogether. */
  let picturedOf = which;
  /** Draws a build, once its model is loaded and its shaders are ready. The old one stays until then. */
  const picture = (id: string): Promise<void> => {
    wanted = id;
    const right = () => wanted === pictured && picturedOf === which;
    if (!fitting && right()) return Promise.resolve();
    return (fitting ??= (async () => {
      await null;   // or it could finish before `fitting` is set
      let said = false;
      try {
        while (!right()) {
          const to = wanted, of = which, model = builds?.model(to, of.structure) ?? (to === 'real' || picturedOf !== of ? { structure: of.structure } : null);
          if (!model || model.structure === rig.structure.printer) { pictured = model ? to : pictured; picturedOf = of; if (!model) wanted = pictured; continue; }
          sayParts(); if (picturedOf !== of) { ui.say(`Loading SIM ${of.id}`, true); said = true; }
          const next = await Printer.load(model.structure, materials, () => {}, of);
          while (mode === 'photo') await new Promise((r) => setTimeout(r, 200));   // the photo needs the old one
          if (of !== which || to !== wanted) { next.dispose(); continue; }   // something else was chosen meanwhile
          await swapPicture(next); pictured = to; picturedOf = of;
        }
      } finally { fitting = null; sayParts(); if (said) ui.say(null); }
    })());
  };
  /** Freezes the picture, changes the printer behind it, and fades over. */
  const swapPicture = async (next: Printer) => {
    const still = document.createElement('canvas'); still.className = 'hold'; still.width = renderer.domElement.width; still.height = renderer.domElement.height;
    live.retouch(); live.render(); still.getContext('2d')!.drawImage(renderer.domElement, 0, 0);
    document.querySelector('#view')!.append(still);
    paused = true;
    try { mount(next); await warmup.run(warmFrames); } finally { paused = false; }
    live.disturb('all');
    await new Promise((r) => setTimeout(r, 120)); still.classList.add('gone'); setTimeout(() => still.remove(), 700);
  };
  const followParts = () => {
    fitted = builds ? builds.match(swapped) : Object.keys(swapped).length ? null : 'real';
    sayParts();
    if (fitted) void picture(fitted).catch(noPicture);
  };
  const noPicture = (e: unknown) => { console.error(e); ui.say(e instanceof NoModels && picturedOf !== which ? `SIM ${which.id} has no 3D models on this PC yet, so this is still SIM ${picturedOf.id}. To make them: ${modelsCommand(which.id)}` : `The picture couldn't change: ${e instanceof Error ? e.message : e}`); };
  const loadBuilds = (p: SimPrinter) => {
    builds = null;
    void Builds.load(p.id).catch((e) => { console.warn('No parts catalog:', e); return null; }).then((b) => { if (p === which) { builds = b; followParts(); } });
  };

  // ----- The link to the simulator -----
  let job: JobInfo = {}, jobOf = '', does = NOTHING, speed = 0, lastXyz: [number, number, number] | null = null;
  /** When Klipper was told to restart, until it's back. */
  let restarting = 0;
  // Moonraker knows what Klipper is busy with, which the state doesn't carry. If it doesn't answer, ask less often.
  let quiet = 0;
  setInterval(() => {
    if (quiet > 0) { quiet--; return; }
    if (link?.status !== 'live' || document.hidden) { does = NOTHING; return; }
    const p = which; whatItDoes(p).then((d) => { if (p !== which) return; does = d; if (d.down === null || performance.now() - restarting > 4000) restarting = 0; if (d.caseLight !== null) caseLight.level = d.caseLight; }, () => { does = NOTHING; quiet = restarting && performance.now() - restarting < 60000 ? 1 : 14; });
  }, 700);
  /** Forgets the last printer's state: its pose, heat and lights aren't the next one's. */
  const switchedOff = () => {
    print.clear(); state = null; lastXyz = null; speed = 0; job = {}; jobOf = ''; stands = ''; does = NOTHING; restarting = 0;
    rig.rest(); printer.changer?.rest(); caseLight.level = 1; room.spool.setColor(SPOOL_RED); live.disturb(true);
  };
  const connect = (listed: SimPrinter) => {
    // An address given for one printer isn't the other's. Nor is its Moonraker the listed one.
    const given = listed.id === askedFor ? q.get('state') : null, p = given ? { ...listed, state: given, moonraker: '' } : listed;
    const cut = hands?.busy ? `${hands.stage} on SIM ${which.id} stops after this step. It says where when you go back.` : null;
    hands?.leave(); link?.close(); quick?.close(); quick = null; nameInAddress(null);
    which = p; localStorage.setItem('printer', p.id); swapped = {}; loadBuilds(p); if (cut) ui.say(cut);
    compare.close(); void compare.outlines(null); switchedOff(); sayLegend(); ui.showPrinter(p); setLook(remember(`look:${p.id}`, p.look));
    const mine: LiveClient = (link = new LiveClient({
      url: p.state,
      onHello: (h) => {
        if (h.structure && h.structure !== p.structure) console.warn(`${h.printer} is a ${h.structure}; this page shows a ${p.structure}`);
        rig.hello(h); sayParts(); void mineToo.welcome();
      },
      onBeads: (b) => print.add(b.bytes, b.first),
      onClear: () => { print.clear(); stands = ''; },
      onTool: (n, tool) => { if (tool) print.setColor(n, tool.color); },
      onMix: (n, color) => print.setColor(n, color),
      onParts: (now) => { swapped = now; followParts(); },
      onStatus: () => { if (link === mine) { sayLink(); sayParts(); } },
      onError: (e) => console.error(e),
    }));
    const mineToo = (hands = new Hands(mine, p));
    sayLink(); link.connect();
  };
  let didBefore = '';
  const sayControls = () => {
    if (quick) { ui.simulation.update(); return; }
    ui.simulation.update(link.status === 'live' ? link.simulation : undefined, link.pace);
    // With nothing loaded, the spool that was taken out still stands there.
    const filament = hands.loaded?.[1] ?? Object.values(link.loaded)[0]; if (filament && !printer.changer && room.spool.setColor(filament.color)) live.disturb(true);
    const did = [hands.busy, hands.waiting, hands.refused?.why].join(); if (did !== didBefore) { didBefore = did; sayParts(); }
    ui.showControls({
    live: link.status === 'live', printing: /printing|paused/.test(state?.print.state ?? ''), loaded: hands.loaded?.[1] ?? null, materials: Object.keys(link.hello?.materials ?? { ABS: 255 }),
    faults: link.faults, print: print.shown > 0, busy: hands.busy, job: hands.job, waiting: hands.waiting, refused: hands.refused, halfway: hands.halfway,
    });
  };
  const sayLegend = () => ui.showLegend(print.shown > 0 && compare.view !== 'distance', print.legend(), state?.tools ?? {});

  // ----- Comparing the print with its model -----
  const compare = new Compare(print.beads);
  compare.listen((picture) => { if (picture) { live.disturb(true); sayLegend(); } });
  let compared: CompareView = 'distance', stands = '';
  /** Tells it what stands where on the plate, once for each print. */
  const sayPlate = () => {
    if (!jobOf || stands === jobOf || quick) return; const file = (stands = jobOf);
    void fileStart(which, file).then((b) => { if (stands === file && b) return compare.outlines(b); }).catch(() => {});   // it finds the objects itself then
  };
  const comparing = (on: boolean) => {
    if (on) { sayPlate(); if (compare.state.file) compare.view = compared; }
    else { if (compare.view !== 'off') compared = compare.view; compare.view = 'off'; }
  };
  // ----- Quick looks -----
  let quicks: { all: QuickIndex | null; job: Pick<QuickJob, 'file' | 'stage' | 'name' | 'text'> & { id?: string } | null; sent: number; failed: string | null; open: boolean } = { all: null, job: null, sent: 0, failed: null, open: false };
  const sayQuicks = () => ui.showQuicks({ ...quicks, shown: quick?.info ?? null });
  const lookFor = async () => {
    const p = which, [all, job] = await Promise.all([quickLooks(p.id).catch(() => null), quickLookJob().catch(() => null)]);
    if (p !== which) return; quicks.all = all ?? quicks.all; if (!sending) quicks.job = job?.printer === p.id ? job : null; sayQuicks();
  };
  setInterval(() => { if (quicks.open && !document.hidden) void lookFor(); }, 2000);
  /** So that opening the page again shows the same one. */
  const nameInAddress = (name: string | null) => { const u = new URL(location.href); if (name) u.searchParams.set('quick', name); else u.searchParams.delete('quick'); if (u.href !== location.href) window.history.replaceState(null, '', u); };
  const openQuick = (name: string) => {
    const cut = hands?.busy ? `${hands.stage} on SIM ${which.id} stops after this step. It says where when you go back.` : null; if (cut) ui.say(cut);
    hands?.leave(); quick?.close();
    compare.close(); void compare.outlines(null); switchedOff(); sayLegend(); quicks.failed = null;
    let paced = false;
    const mine: QuickLook = (quick = new QuickLook({
      printer: which.id, name,
      onHello: (h) => rig.hello(h), onBeads: (b) => print.add(b.bytes, b.first), onClear: () => print.clear(),
      onTool: (n, tool) => { if (tool) { print.setColor(n, tool.color); if (room.spool.setColor(tool.color)) live.disturb(true); } }, onMix: (n, color) => print.setColor(n, color),
      onStatus: () => { if (quick === mine) sayLink(); },
      onInfo: (i) => {
        if (quick !== mine) return;
        // Fast enough to see the whole print in a minute or two.
        if (!paced && !i.making && i.seconds) { paced = true; if (Math.abs(mine.playback.speed) === 1) mine.playback.speed = [1, 10, 60, 600].find((s) => i.seconds / s <= 150) ?? 600; }
        sayQuicks();
      },
      onError: (e) => { if (quick === mine) { quicks.failed = e; ui.say(e); sayLink(); sayQuicks(); } },
    }));
    link?.close(); swapped = {}; followParts(); nameInAddress(name); ui.showControls({ live: false, printing: false, loaded: null, materials: [], faults: [], print: false, busy: null, job: 'parts', waiting: false, refused: null, halfway: null });
    sayLink(); mine.connect(); sayQuicks();
  };
  /** Stops the one that's being made. If that's the one on screen, there's nothing left to look at. */
  const cancelQuick = async () => {
    const half = quick && (quick.info.making || !quick.history) ? quick : null;
    try { await cancelQuickLook(quicks.job?.id); if (half && quick === half) { connect(PRINTERS.find((p) => p.id === which.id)!); quicks.failed = 'The quick look was canceled.'; } }
    catch (e) { ui.say(e instanceof Error ? e.message : String(e)); }
    quicks.job = null; sayQuicks();
  };
  let sending = false, uploading = false;
  const makeQuick = async (f: File) => {
    const p = which; quicks.failed = null; quicks.sent = 0; sending = true; quicks.job = { file: f.name, stage: 'receiving', name: null, text: null }; sayQuicks();
    try {
      const name = await makeQuickLook(p.id, f, f.name, { onStage: (stage, sent, text) => { quicks.job = { file: f.name, stage, name: null, text }; quicks.sent = sent; sayQuicks(); } });
      if (p === which) openQuick(name);
    } catch (e) { quicks.job = null; quicks.failed = e instanceof Error ? e.message : String(e); if (!quicks.open) ui.say(quicks.failed); }
    finally { sending = false; void lookFor(); }
  };
  const sayLink = () => quick ? ui.showQuickLook(quick.status, quick.history !== null) : ui.showLink(link.status, link.history !== null, which.id, startCommand(which));
  void diskTrouble().then((t) => { if (t) ui.say(t, true); }, () => {});

  const setLook = (l: Look) => { looks = l; materials.setPalette(l); setFrame(l.frame); ui.showLook(l); live.disturb(true); };

  // ----- Photo mode -----
  const sayPhoto = () => ui.photoProgress(photo.stage || 'building', photo.samples / photo.target, photo.left, photo.took);
  photo.onprogress = sayPhoto;
  photo.extras = () => { const m = print.asMesh(materials.solid, camera, renderer.domElement.height); return [...(m ? [m] : []), ...printer.forPhoto()]; };
  let wasLive = false;
  const setMode = async (m: 'live' | 'photo') => {
    if (m === mode || paused) return;
    ui.photoMode(m === 'photo');
    if (m === 'photo') {
      wasLive = source().playback.mode === 'live'; source().playback.pause();
      tools.stop(); tools.hover(null); controls.enabled = false; mode = m;
      printer.photoMode(true); room.photoMode(true); await photo.begin(); return;
    }
    photo.end(); printer.photoMode(false); room.photoMode(false); controls.enabled = true; mode = m; live.disturb(true);
    if (wasLive) source().playback.live();
  };

  const guard = (what: Promise<unknown>) => { what.catch((e) => ui.say(e instanceof Error ? e.message : String(e))); };
  const ui: Ui = new Ui(document.querySelector('#ui')!, {
    views,
    printers: PRINTERS, choosePrinter: (id) => {
      ui.showPrinter(which);
      if (id === which.id || !PRINTERS.some((p) => p.id === id)) return;
      if (uploading || sending) { ui.say('Finish sending the file before switching printers.'); return; }
      location.assign(printerUrl(location.href, id));
    },
    goTo: (id) => goTo(id),
    explode: (k) => { takeApart(view.scope, k); },
    enclosure: (s) => { box0 = s; enclosure.set(s, !!view.tipped); },
    zoomTo: (p) => { follow(p); tools.zoomTo(p); ui.markView(null); },
    setGhost: (p, on) => tools.setGhost(p, on), isGhost: (p) => tools.ghosts.has(p), clearGhosts: () => tools.clearGhosts(),
    setQuality: (v) => { localStorage.setItem('quality', v); fit.most = pixels(v); live.setQuality(v); },
    setLook: (l) => { localStorage.setItem(`look:${which.id}`, JSON.stringify(l)); setLook(l); },
    setMood: (name) => sim.setMood(name),
    setLeds: (on) => { leds.on = on; live.disturb(true); },
    setCaseLight: (on) => { caseLight.on = on; },
    setSound: (on, volume) => {
      localStorage.setItem('sound', JSON.stringify({ on, volume })); sound.setVolume(volume);
      if (on !== sound.wanted) sound.turn(on).catch((e) => { console.error(e); ui.say("The sound didn't start"); });
    },
    takePhoto: () => void setMode('photo').catch((e) => { console.error(e); void setMode('live'); }),
    leavePhoto: () => void setMode('live'),
    savePhoto: () => void photo.save(`sim-${which.id}`),
    close: () => tools.choose(null),
    togglePlay: () => {
      const p = source().playback;
      if (source().status !== 'live' && p.mode === 'live') { p.seek(p.state.newest - 15); p.play(); }   // there's only the past to play
      else if (p.playing) p.pause(); else p.play();
    },
    goLive: () => source().playback.live(),
    seek: (k) => { const b = source().playback, p = b.state; b.seek(p.oldest + k * (p.newest - p.oldest)); },
    simulation: (args) => {
      if (quick || link.status !== 'live') return;
      const mine = link;
      guard(mine.do('simulation', args).then(() => {
        if (mine === link && !quick && ('rate' in args || 'resume' in args)) mine.playback.live();
      }));
    },
    inspect: (t) => {
      if (quick) return;
      if (t < link.playback.state.oldest) { ui.say('That collision is outside the replay history.'); return; }
      link.playback.seek(t); link.playback.pause(); goTo('toolhead');
    },
    setSpeed: (s) => { const b = source().playback; b.setSpeed(s); b.play(); },
    nudge: (s) => source().playback.nudge(s),
    colorBy: (m) => { print.colorBy(m); live.disturb(true); sayLegend(); },
    fit: (id) => {
      const real = id === builds?.real.build.id;
      void hands.fit(real ? 'real' : id, (answer) => {
        link.playback.live(); ui.showSwap(id, answer as never);
        ui.say(real ? `SIM ${which.id} has ${own(!!which.design).its} again` : `SIM ${which.id} now has ${nameOf(builds!.get(id)!)}`);
      });
    },
    giveUp: () => hands.giveUp(),
    dismiss: () => hands.dismiss(),
    look: (id) => { void picture(id).catch(noPicture); if (builds?.model(id, which.structure) && view.scope !== 'toolhead') goTo('toolhead'); },
    print: async (f, clear) => {
      if (uploading) return;
      const target = which, session = link;
      uploading = true;
      try {
        if (clear) {
          if (hands.busy) { ui.say(`${f.name} wasn't started: SIM ${which.id} is busy`); return; }
          const on = which; ui.openControls(true); await hands.clearPlate();
          if (hands.refused || on !== which) { ui.say(`${f.name} wasn't started: the last print is still on the plate`); return; }
        }
        ui.say(`Sending ${f.name}`, true);
        await printFile(target, f, (k) => ui.say(k < 1 ? `Sending ${f.name}, ${Math.round(k * 100)}%` : `Starting ${f.name}`, true));
        ui.say(`${f.name} is starting on SIM ${target.id}`);
        if (link === session && !quick) session.playback.live();
      } catch (e) { ui.say(e instanceof Error ? e.message : String(e)); }
      finally { uploading = false; }
    },
    halt: () => { guard(link.do('stop').then(() => { does = { ...NOTHING, down: 'Emergency stop' }; ui.say('Everything has stopped'); })); },
    restart: () => { restarting = performance.now(); does = NOTHING; quiet = 0; guard(restartKlipper(which).catch((e) => { restarting = 0; throw e; })); },
    hands: { load: (m, c) => void hands.load(m, c), unload: () => void hands.unload(), clearPlate: () => void hands.clearPlate(), giveUp: () => hands.giveUp(), fault: (n, on) => void hands.fault(n, on) },
    stopPrint: () => { ui.say('Stopping the print', true); guard(stopPrint(which).then(() => ui.say('The print was stopped'))); },
    comparing,
    looking: (on) => { quicks.open = on; if (on) { sayQuicks(); void lookFor(); } },
    quick: {
      open: openQuick, make: (f) => void makeQuick(f), cancel: () => void cancelQuick(),
      leave: () => connect(PRINTERS.find((p) => p.id === which.id)!), seek: (t) => { if (quick) { quick.playback.seek(t); quick.playback.pause(); } },
    },
  }, { quality: live.quality, look: looks, sound: heard, printer: which.id, compare: new ComparePanel(compare) });

  mount(first);
  goTo(views[q.get('view') ?? ''] ? q.get('view')! : 'printer', true);
  connect(which);

  // Pointing, choosing and flying. A drag isn't a click.
  const canvas = renderer.domElement;
  let down: { x: number; y: number } | null = null, moved: PointerEvent | null = null;
  canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; tools.stop(); ui.showTip(null); });
  canvas.addEventListener('pointermove', (e) => { moved = e; });
  canvas.addEventListener('pointerleave', () => { moved = null; tools.hover(null); ui.showTip(null); });
  const at = (e: PointerEvent | MouseEvent) => tools.pick((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2);
  canvas.addEventListener('pointerup', (e) => {
    const still = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4; down = null;
    if (still && mode === 'live' && e.button === 0) tools.choose(at(e)?.part ?? null);
  });
  canvas.addEventListener('dblclick', (e) => { const h = mode === 'live' && at(e); if (h) hooksZoom(h.part); });
  const hooksZoom = (p: Part) => { follow(p); tools.zoomTo(p); ui.markView(null); };

  controls.addEventListener('change', () => {
    live.disturb(); aimed = true;
    if (view.scope === 'toolhead' && enclosure.state !== box0 && !tools.flying && !apart.toolhead && camera.position.distanceTo(controls.target) > 0.95) { enclosure.set(box0, false); ui.markEnclosure(box0); }
  });
  controls.addEventListener('start', () => ui.markView(null));

  // ----- What the printer is doing -----
  const pose = new Float64Array(24);
  /** True if anything of the printer moved since the last time. */
  const moving = (s: LiveState) => {
    let i = 0, changed = false;
    const put = (v: number, least: number) => { if (Math.abs(pose[i] - v) > least) { pose[i] = v; changed = true; } i++; };
    for (const v of s.xyz) put(v, 1e-5); for (const v of s.gantry) put(v, 1e-5); put(s.tap, 1e-5);
    for (const n in s.motors) if (i < 18) put(s.motors[n], 1e-5);
    put(s.beads, 0); for (const n in s.fanRun) if (i < 24) put(s.fanRun[n], 1e-6);
    return changed;
  };
  const NAMES: Record<string, string> = { extruder: 'Nozzle', heater_bed: 'Bed', frame: 'Chamber' };
  let wrote = 0, failed = '';
  const report = (now: number, s: LiveState) => {
    if (now - wrote < 0.1) return; wrote = now;
    if (quick?.history) {   // at 600 times the speed, or standing still, what moved on screen doesn't tell
      const h = quick.history, t = s.t, [x, y, z] = s.xyz, b = h.sample(Math.max(0, t - 0.04)).xyz, gone = Math.hypot(x - b[0], y - b[1], z - b[2]);
      speed = gone / 0.04; h.sample(t);   // it reuses one object, so put this moment back
    }
    const file = s.print.file ?? '';
    const src = source(), at = quick?.layerAt(s.t) ?? null;
    if (file && file !== jobOf && !quick) { jobOf = file; job = {}; const p = which; void jobInfo(p, file).then((j) => { if (jobOf === file && p === which) job = j; }).catch((e) => { if (failed !== file) { failed = file; console.warn(e.message); } }); }
    if (src.status !== 'live' && src.playback.mode === 'live') speed = 0;
    if (compare.view !== 'off') sayPlate(); sayLegend(); sayControls(); if (tools.chosen) ui.showReadings(readings.read(tools.chosen, s));
    const p = src.playback.state, layer = quick ? at : print.layer(), span = p.newest - p.oldest;
    ui.update({
      state: s.print.state, stage: String(s.print.stage ?? (!quick && link.playback.mode === 'live' ? hands.stage ?? does.doing : null) ?? ''), message: String(s.print.message ?? ''), file, progress: s.print.progress ?? null,
      layer: layer && layer.n, layers: at?.of ?? job.layers ?? does.layers, z: s.xyz[2], speed,
      changer: s.changer, trouble: s.changer?.trouble && s.t - s.changer.trouble.t < 180 ? s.changer.trouble.what : null, temps: Object.keys(NAMES).filter((n) => n in s.temps).map((n) => ({ name: NAMES[n], now: s.temps[n], want: s.targets[n] ?? 0 })),
      linked: src.status === 'live', pace: quick ? 1 : link.pace, down: does.down, restarting: restarting > 0, canHalt: !quick && !!link.hello?.controls.includes('stop'),
      quick: quick && { growing: quick.history?.growing ?? false, marks: quick.marks() },
      playback: { mode: p.mode, playing: p.playing, speed: p.speed, behind: p.behind, share: span > 0 ? (p.t - p.oldest) / span : 1, span },
    });
  };

  let last = 0, before = performance.now() / 1000, looked = 0;
  /** Tests stop the clock and ask for moments of their own. */
  let held: { t: number; step: number } | null = null;
  const frame = () => {
    const now = performance.now() / 1000, dt = Math.min(now - before, 0.1); before = now;
    frameSeed.value = (frameSeed.value + 1) % 4096;
    if (paused) return;
    if (mode === 'photo') { photo.render(); last++; return; }

    let changed = enclosure.update(dt);
    if (changed) { stand(enclosure.tipped); showPanels(); outline.invalidate(); reshade(); if (printer.changer) printer.changer.standing = !enclosure.tipped; }
    skipCovered();
    const s = held ? source().history?.sample(held.t) ?? null : source().sample(now), step = held ? held.step : source().playback.step;
    if (s) {
      if (moving(s) || !state) changed = true;
      state = s;
      if (quick) s.leds = leds.printing;   // not in the file, and the nozzle would be in the dark
      rig.update(s, { step, camera });
      const beside = printer.changer?.update(s.changer, s.motors, s.leds); if (beside === 'moved') changed = true; else if (beside) live.flicker();
      if (!held) sound.follow(source(), now);
      if (print.show(held ? s.beads : source().beadsToShow(s), s)) changed = true;
      if (!quick && lastXyz && Math.abs(step) > 1e-4) { const v = Math.hypot(s.xyz[0] - lastXyz[0], s.xyz[1] - lastXyz[1], s.xyz[2] - lastXyz[2]) / Math.abs(step); speed += (Math.min(v, 2000) - speed) * (1 - Math.exp(-Math.abs(step) * 5)); }
      lastXyz = [s.xyz[0], s.xyz[1], s.xyz[2]];
      report(now, s);
    }
    if (leds.update()) changed = true;
    caseLight.powered = !!state || !!quick; if (caseLight.update()) changed = true;
    if (shadeSome(now, dt, state?.xyz[2] ?? 0)) changed = true;
    if (ride) { seatOf(ride, rides); rode.sub(rides).negate(); if (rode.lengthSq() > 0) { tools.carry(rode); aimed = true; } rode.copy(rides); }
    // After a long jump the print's shadows take a few more frames.
    if (changed || print.beads.stats().catchingUp) live.disturb(true);

    if (tools.update()) aimed = true;
    controls.update(); room.makeWay(camera.position);
    if ((aimed || changed) && now - looked > 0.12) { looked = now; aimed = false; refocus(); }
    pullFocus(0.22); frameShadows();
    if (moved && !down) {
      const e = moved; moved = null;
      const h = at(e); tools.hover(h?.part ?? null);
      ui.showTip(h ? h.part.title : null, e.clientX, e.clientY);
    }
    if (live.done) return;
    for (const o of printer.all) o.updateMatrixWorld();
    outline.update(); showInside();
    if (live.render()) last++;
  };
  // Compile everything the first pictures need before showing one. Five frames reach the ones that
  // only draw once the picture is still.
  const warmup = new Warmup(renderer), warmFrames = () => { const { patience } = live; live.patience = 0; live.disturb('all'); for (let i = 0; i < 5; i++) live.render(); live.patience = patience; };
  for (const o of printer.all) o.updateMatrixWorld(true); frameShadows(); showInside();
  await warmup.run(() => { relight(); warmFrames(); }, (k) => onProgress(`Lighting, ${Math.round(k * 100)}%`));
  relight(); live.disturb('all'); if (q.get('quick')) openQuick(q.get('quick')!);
  renderer.setAnimationLoop(frame);

  const sim = {
    presets: PRESETS,
    THREE, renderer, scene, camera, controls, live, photo, look, inside, printSettings, materials, room, print, ui, leds, caseLight, relight, setMode, refocus, picture,
    get printer() { return printer; }, get rig() { return rig; }, get parts() { return parts; }, get batches() { return batches; }, get tools() { return tools; }, get enclosure() { return enclosure; }, get indexed() { return indexed; }, get pictured() { return pictured; }, get fitting() { return fitting; }, get builds() { return builds; },
    takeApart: (k: number) => { takeApart(view.scope, k); ui.showApart(k); },
    setView: (name: string) => goTo(name, true), goTo, get views() { return Object.keys(views); },
    get link() { return link; }, get quick() { return quick; }, openQuick, get state() { return state; },
    /** Shows a kept moment and stays there, or with null goes back to playing. */
    hold(t: number | null, step = 0) { held = t === null ? null : { t, step }; },
    get frames() { return last; },
    sound,
    setMood(name: string) { room.setMood(MOODS[name]); relight(); live.disturb(true); },
    ready: true,
  };
  (window as any).sim = sim;
  return sim;
}
