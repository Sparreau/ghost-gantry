// Demo of web/src/live and web/src/rig together, against the mock simulator (or a real one with
// ?url=ws://127.0.0.1:28200/state), or a quick look with ?quick=voron-24/cube-40x30. It shows the model the simulator names, or the stand-in if there
// is none or with ?standin. ?lod=1 for simpler parts. The lighting is only good enough to judge the motion.
import * as THREE from 'three/webgpu';
import { mrt, output, pass, vec4, velocity } from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { createBeads, requestBeadDevice } from '../../src/beads/index.ts';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { LiveClient, type Hello, type LiveState, type BeadBatch, type PrintSource, type Tool } from '../../src/live/index.ts';
import { QuickLook } from '../../src/quicklook/index.ts';
import { QuickPanel, clock } from './quick-panel.ts';
import { Rig, voron24, voron24Model, type Structure, type V3 } from '../../src/rig/index.ts';

const Q = new URLSearchParams(location.search), $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Camera places in the stand-in's printer axes, mm. `on` fixes the view to a moving body; `by` moves
 * it to where another model has that part. */
const VIEWS: Record<string, { eye: V3; at: V3; fov?: number; on?: string; by?: string }> = {
  'Whole printer': { eye: [640, -880, 620], at: [172, 150, 165], fov: 32 },
  Gantry: { eye: [540, -330, 560], at: [165, 200, 60], fov: 34, on: 'gantry' },
  Toolhead: { eye: [10, -90, 150], at: [127, 128, 84], fov: 30, on: 'toolhead', by: 'nozzle' },
  Nozzle: { eye: [64, 176, 48], at: [127, 131, 32], fov: 30, on: 'toolhead', by: 'nozzle' },
  'A drive': { eye: [300, 330, 230], at: [364, 455, 78], fov: 26, on: 'gantry', by: 'a_pulley' },
  'Front idler': { eye: [20, -130, 150], at: [-49, 6, 78], fov: 26, on: 'gantry', by: 'b_front_left' },
  'Left joint': { eye: [60, 60, 170], at: [-45, 160, 78], fov: 24, on: 'x_beam', by: 'b_joint_left' },
  'Z drive': { eye: [-150, -190, -45], at: [-35, -10, -86], fov: 26, by: 'z0_big_pulley' },
  'Rail carriage': { eye: [-128, 128, 62], at: [-68, 160, 64.5], fov: 24, on: 'x_beam', by: 'b_joint_left' },
  Fans: { eye: [60, -40, 105], at: [127, 95, 92], fov: 26, on: 'toolhead', by: 'nozzle' },
  'Skirt fans': { eye: [720, 130, 20], at: [420, 180, -88], fov: 30, by: 'controller_fan' },
  'Extruder gears': { eye: [40, 235, 190], at: [120, 158, 127], fov: 24, on: 'toolhead', by: 'drive_gear' },
  'Filament drive': { eye: [140, 82, 195], at: [126, 139, 127], fov: 22, on: 'toolhead', by: 'drive_gear' },
  Tap: { eye: [-60, 60, 140], at: [122, 146, 84], fov: 24, on: 'x_carriage', by: 'tap_rail' },
  Display: { eye: [150, -190, -20], at: [165, -40, -88], fov: 24, by: 'mini12864' },
  Top: { eye: [165, 120, 1250], at: [165, 170, 100], fov: 32 },
};

/** Where a structure has a part, for `by`. */
function place(s: Structure, id: string): V3 | undefined {
  return id === 'nozzle' ? s.nozzle.at : (s.wheels.find((w) => w.id === id) ?? s.fans?.find((f) => f.id === id) ?? s.displays?.find((d) => d.id === id) ?? s.rails?.filter((r) => r.id === id).map((r) => ({ center: r.start }))[0])?.center;
}

/** The model a simulator names: from the catalog, or a stand-in that size. */
async function load(name: string): Promise<{ structure: Structure; model: THREE.Group; seconds: number }> {
  const t = performance.now(), answer = Q.has('standin') ? null : await fetch(`/structure/${encodeURIComponent(name)}`), model = new THREE.Group();
  if (!answer?.ok) {
    const structure = voron24({ size: Number(/-(\d+)/.exec(name)?.[1] ?? 330), name: `${name} stand-in` });
    return { structure, model: voron24Model(structure), seconds: 0 };
  }
  const structure = await answer.json() as Structure, lod = Number(Q.get('lod') ?? 0);
  for (const g of await Promise.all((structure.model?.files ?? []).map((f) => new GLTFLoader().loadAsync(`/models/${f}`)))) model.add(g.scene);
  const all: THREE.Object3D[] = []; model.traverse((o) => { all.push(o); o.castShadow = o.receiveShadow = true; });
  for (const o of all) { const kids = o.children.filter((c) => /__lod\d$/.test(c.userData.name ?? c.name)); kids.forEach((c, i) => { c.visible = i === Math.min(lod, kids.length - 1); }); }
  return { structure, model, seconds: (performance.now() - t) / 1000 };
}

async function start() {
  const canvas = $<HTMLCanvasElement>('view');
  const gpu = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!gpu) throw new Error('this browser has no WebGPU');
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, device: await requestBeadDevice(gpu) } as any);
  renderer.setPixelRatio(Number(Q.get('ratio') ?? Math.min(devicePixelRatio, 2)));
  renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
  await renderer.init();

  const back = renderer.backend as any, info = back.device?.adapterInfo;
  const adapter = `${back.isWebGPUBackend ? 'WebGPU' : 'WebGL'} ${info?.vendor ?? ''} ${info?.architecture ?? ''} ${info?.description ?? ''}`;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x24272b);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture; scene.environmentIntensity = 0.8;
  const key = new THREE.DirectionalLight(0xfff3e4, 2.3);
  key.position.set(0.7, 1.5, 0.9); key.target.position.set(0.17, 0.1, -0.17);
  key.castShadow = true; key.shadow.mapSize.set(4096, 4096); key.shadow.radius = 3; key.shadow.normalBias = 0.0012; key.shadow.bias = -0.0006;
  Object.assign(key.shadow.camera, { left: -0.6, right: 0.6, top: 0.6, bottom: -0.6, near: 0.2, far: 3 });
  const fill = new THREE.DirectionalLight(0xcfe0ff, 0.5); fill.position.set(-1, 0.6, 0.5);
  scene.add(key, key.target, fill);
  const floor = new THREE.Mesh(new THREE.CircleGeometry(3, 64), new THREE.MeshStandardNodeMaterial({ color: 0x2c2f33, roughness: 0.85 }));
  floor.rotation.x = -Math.PI / 2; floor.position.y = -0.121; floor.receiveShadow = true; scene.add(floor);

  // Connect first: the simulator says which printer it is. Beads and frames gather while its model loads.
  const beads = createBeads(renderer, { capacity: 400_000 }), colors: string[] = [];
  let rig: Rig | null = null, met = (_: Hello) => {};
  const introduced = new Promise<Hello>((ok) => { met = ok; });
  const quick = Q.get('quick')?.split('/'), panel = quick && new QuickPanel(quick[0], $('marks'));
  if (panel) { document.body.append(panel.element); $('live').textContent = 'End'; for (const [text, v] of [['10x', 10], ['60x', 60], ['600x', 600], ['3600x', 3600]]) $<HTMLSelectElement>('speed').append(new Option(String(text), String(v))); }
  // The two are the same to everything below.
  const says = {
    onHello: (h: Hello) => { met(h); if (rig && h.structure !== shown) location.reload(); rig?.hello(h); },
    onBeads: (b: BeadBatch) => { beads.append(b.bytes, b.first); },
    onClear: () => beads.clear(),
    onTool: (n: number, tool: Tool | null) => { if (tool) { colors[n] = tool.color; beads.setToolColor(n, tool.color, 0.3); } },
    onMix: (n: number, color: string) => { colors[n] = color; beads.setToolColor(n, color, 0.3); },
    onError: (e: string) => { console.error(e); if (panel) panel.error(e); },
  };
  const recording: QuickLook | null = quick ? new QuickLook({ ...says, printer: quick[0], name: quick[1], onInfo: (info) => panel!.show(info, recording!) }) : null;
  const live: PrintSource = recording ?? new LiveClient({ ...says, url: Q.get('url') ?? `ws://${location.host}/state` });
  live.connect();
  $('status').textContent = 'Connecting to the simulator';
  const hello = await introduced, shown = hello.structure;
  $('status').textContent = `Loading ${shown}`;
  const { structure, model, seconds } = await load(shown ?? 'voron24-330');
  rig = new Rig(structure); rig.hello(live.hello!);
  const attached = rig.attachModel(model);
  if (attached.missing.length) console.error('nodes missing:', attached.missing);
  scene.add(rig.root);
  const reference = voron24({ size: 350 });

  const camera = new THREE.PerspectiveCamera(32, 1, 0.005, 12);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true; controls.dampingFactor = 0.12;
  let view = 'Whole printer';
  const rest = new THREE.Vector3(), moved = new THREE.Vector3(), carry = new THREE.Vector3();
  /** How far the followed body has moved since the CAD pose, in meters, Y up. */
  const follow = (out: THREE.Vector3) => {
    const on = VIEWS[view].on;
    if (!on) return out.set(0, 0, 0);
    const at = structure.nozzle.at, m = rig!.bodies.get(on)!.matrix;
    out.set(...at).applyMatrix4(m); out.x -= at[0]; out.y -= at[1]; out.z -= at[2];
    return out.set(out.x / 1000, out.z / 1000, -out.y / 1000);
  };
  const look = (name: string) => {
    view = VIEWS[name] ? name : 'Whole printer';
    const v = VIEWS[view], f = follow(rest), here = v.by && place(structure, v.by), there = v.by && place(reference, v.by);
    if (here && there) { f.x += (here[0] - there[0]) / 1000; f.y += (here[2] - there[2]) / 1000; f.z -= (here[1] - there[1]) / 1000; }
    camera.position.set(v.eye[0] / 1000 + f.x, v.eye[2] / 1000 + f.y, -v.eye[1] / 1000 + f.z);
    controls.target.set(v.at[0] / 1000 + f.x, v.at[2] / 1000 + f.y, -v.at[1] / 1000 + f.z);
    camera.fov = v.fov ?? 32; camera.updateProjectionMatrix(); controls.update();
    $<HTMLSelectElement>('camera').value = view;
  };

  // The print, drawn by web/src/beads. It shows finished beads; the one being laid is drawn here.
  beads.setLight(key);
  rig.axes.add(beads.object);
  const sheets = new Map<THREE.Material, THREE.Material>();
  rig.root.traverse((o) => {
    const m = o as THREE.Mesh, was = m.material as THREE.MeshStandardMaterial;
    if (!m.isMesh || !(o.name === 'pei_sheet' || was.name === 'pei')) return;
    let now = sheets.get(was) as any;
    if (!now) { now = new THREE.MeshStandardNodeMaterial({ name: was.name, color: was.color, roughness: was.roughness, metalness: was.metalness, map: was.map }); now.receivedShadowNode = beads.shadowFor(); sheets.set(was, now); }
    m.material = now;
  });
  const nowMaterial = new THREE.MeshStandardNodeMaterial({ roughness: 0.4 });
  const now = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 12, 1).rotateZ(Math.PI / 2).rotateX(Math.PI / 2), nowMaterial);
  now.matrixAutoUpdate = false; now.frustumCulled = false; now.castShadow = true;
  rig.axes.add(now);
  const setNow = ([x0, y0, top, w_um, h_um]: ArrayLike<number> & Iterable<number>, x1: number, y1: number) => {
    const w = w_um / 1000, h = h_um / 1000, l = Math.hypot(x1 - x0, y1 - y0) || 1e-4, c = (x1 - x0) / l, d = (y1 - y0) / l, L = l + w * 0.5;
    now.matrix.set(c * L, -d * w, 0, (x0 + x1) / 2, d * L, c * w, 0, (y0 + y1) / 2, 0, 0, h, top - h / 2, 0, 0, 0, 1);
    now.matrixWorldNeedsUpdate = true;
  };

  // Controls.
  const pick = $<HTMLSelectElement>('camera'), time = $<HTMLInputElement>('time'), speed = $<HTMLSelectElement>('speed');
  for (const n of Object.keys(VIEWS)) pick.append(new Option(n, n));
  pick.onchange = () => { look(pick.value); pick.blur(); };
  $('live').onclick = () => { live.playback.live(); speed.value = '1'; };
  const toggle = () => (live.playback.playing ? live.playback.pause() : live.playback.play());
  $('play').onclick = toggle;
  speed.onchange = () => { live.playback.setSpeed(Number(speed.value)); speed.blur(); };
  let dragging = false;
  time.oninput = () => { dragging = true; const p = live.playback.state; live.playback.seek(p.oldest + Number(time.value) * (p.newest - p.oldest)); };
  time.onchange = () => { dragging = false; };
  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLSelectElement) return;
    if (e.key === ' ') { toggle(); e.preventDefault(); }
    if (e.key === ',') live.playback.nudge(-0.004);
    if (e.key === '.') live.playback.nudge(0.004);
  });

  const size = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); };
  addEventListener('resize', size); size();

  // ?show=velocity draws motion vectors, as temporal anti-aliasing would get them: red is movement
  // across the screen, green up it, gray is still.
  let render = () => renderer.render(scene, camera);
  if (Q.get('show') === 'velocity') {
    const p = pass(scene, camera); p.setMRT(mrt({ output, velocity }));
    const line = new THREE.RenderPipeline(renderer), v = p.getTextureNode('velocity') as any;
    line.outputColorTransform = false; line.outputNode = vec4(v.rg.mul(Number(Q.get('gain') ?? 20)).add(0.5), 0.5, 1) as any;
    render = () => line.render();
  }

  let state: LiveState | null = null, held = false, frames = 0;
  const cost: number[] = [], gaps: number[] = [];
  /** Draws one moment. Tests call it with a time of their own. */
  const draw = (s: LiveState, step: number, exact = held) => {
    state = s;
    follow(rest); rig!.update(s, { step, camera }); follow(moved); carry.copy(moved).sub(rest);
    camera.position.add(carry); controls.target.add(carry); controls.update(); camera.updateMatrixWorld();
    beads.setVisibleCount(exact ? s.beads : live.beadsToShow(s));
    now.visible = !!s.laying;
    if (s.laying) { setNow(s.laying, s.xyz[0], s.xyz[1]); nowMaterial.color.set(colors[s.laying[6]] ?? '#888888'); }
    render();
    if (rig!.cost > 0) { cost.push(rig!.cost); if (cost.length > 600) cost.shift(); }
    frames++;
  };
  let before = 0, wrote = 0;
  const queue: { t: number; step: number; done(): void }[] = [];
  renderer.setAnimationLoop((ms: number) => {
    if (before) { gaps.push(ms - before); if (gaps.length > 600) gaps.shift(); }
    before = ms;
    // Moments asked for by a test, drawn here because three.js keeps last frame's positions (for
    // motion vectors) only from one turn of its own loop to the next.
    if (held) {
      const q = queue.shift();
      if (q) { draw(live.history!.sample(q.t), q.step); q.done(); }
      return;
    }
    const s = live.sample();
    if (s) draw(s, live.playback.step); else renderer.render(scene, camera);
    if (ms - wrote > 120) { wrote = ms; show(s); }
  });
  function show(s: LiveState | null) {
    const p = live.playback.state;
    $('live').classList.toggle('on', p.mode === 'live'); $('play').textContent = p.playing ? 'Pause' : 'Play';
    if (!dragging) time.value = String(p.mode === 'live' ? 1 : (p.t - p.oldest) / (p.newest - p.oldest || 1));
    const layer = recording?.layerAt(p.t);
    $('clock').textContent = recording ? `${clock(p.t)} of ${clock(p.newest)}` : p.mode === 'live' ? `live, ${(p.behind * 1000).toFixed(0)} ms` : `${(p.t - p.newest).toFixed(2)} s`;
    if (!s) { $('status').textContent = live.status === 'live' ? 'Waiting for the first frame' : 'Connecting to the simulator'; return; }
    const mean = cost.reduce((a, b) => a + b, 0) / (cost.length || 1);
    const deg = (v: number) => `${v.toFixed(0)}\u00b0`;
    $('status').innerHTML = `<b></b>\n${s.print.stage || s.print.state}${s.print.message ? `: ${s.print.message}` : ''}\nX ${s.xyz[0].toFixed(1)}  Y ${s.xyz[1].toFixed(1)}  Z ${s.xyz[2].toFixed(2)}  Tap ${s.tap.toFixed(2)}\nNozzle ${deg(s.temps.extruder ?? 0)} / ${deg(s.targets.extruder ?? 0)}${'heater_bed' in s.temps ? `   Bed ${deg(s.temps.heater_bed)} / ${deg(s.targets.heater_bed ?? 0)}` : ''}\n${s.beads.toLocaleString('en-US')} beads\n${layer ? `Layer ${layer.n} of ${layer.of}\n` : ''}Rig update ${mean.toFixed(2)} ms${recording || live.status === 'live' ? '' : '\nReconnecting'}`;
    $('status').firstElementChild!.textContent = live.hello?.printer ?? '';
  }
  look(Q.get('view') ?? 'Whole printer');
  if (Q.has('bare')) document.body.classList.add('bare');

  // For tools/shots.mts.
  Object.assign(window, { demo: {
    /** Hides the parts whose CAD path or name matches, to look inside. */
    hide(pattern: string) { const p = pattern && new RegExp(pattern); rig!.root.traverse((o) => { if (o.userData.cad_path || /^chain:/.test(o.name)) o.visible = !(p && p.test(o.userData.cad_path ?? o.name)); }); },
    ready: true, live, rig, beads, structure, render: () => render(), loaded: { seconds, model: structure.printer, missing: attached.missing }, renderer, camera, look, views: Object.keys(VIEWS),
    hold(on: boolean) { held = on; },
    /** Draws the kept moment `t`, as if `step` seconds had passed since the last one drawn. */
    async at(t: number, step: number) {
      held = true;
      const ask = (at: number, by: number) => new Promise<void>((done) => queue.push({ t: at, step: by, done }));
      if (step) void ask(t - step, 0);
      await ask(t, step);
      await (renderer.backend as any).device?.queue.onSubmittedWorkDone();
      return { t: state!.t, xyz: Array.from(state!.xyz), stage: state!.print.stage, beads: state!.beads, drawn: beads.core.end - beads.core.first };
    },
    range: () => live.playback.state,
    /** Drags the slider as a hand would, and times every picture until the graphics card has finished it. */
    async scrub(seconds: number) {
      const P = live.playback, { oldest, newest } = P.state, out: Record<string, string> = {}, done = () => (renderer.backend as any).device.queue.onSubmittedWorkDone() as Promise<void>;
      const hands: Record<string, (t: number) => number> = {
        'not moving': () => 0.9, 'slowly forward': (t) => 0.8 + t * 0.002, 'slowly back': (t) => 0.9 - t * 0.002,
        'end to end and back in 2 s': (t) => 0.5 + 0.5 * Math.sin(t * Math.PI), 'a jump every 0.3 s': (t) => (Math.floor(t / 0.3) * 0.618034) % 1,
      };
      held = true; P.pause();
      for (const [name, at] of Object.entries(hands)) {
        P.seek(oldest + at(0) * (newest - oldest)); for (let i = 0; i < 12; i++) { draw(live.sample()!, 0, false); await done(); }
        const all: number[] = [], finding: number[] = [], jumps: number[] = []; let was = -1;
        for (const t0 = performance.now(); performance.now() - t0 < seconds * 1000; ) {
          const t = performance.now(), to = at((t - t0) / 1000);
          P.seek(oldest + to * (newest - oldest)); const s = live.sample()!, found = performance.now();
          draw(s, 0, false); await done(); const ms = performance.now() - t;
          all.push(ms); finding.push(found - t); if (was >= 0 && Math.abs(to - was) > 0.05) jumps.push(ms); was = to;
        }
        const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * p)] ?? 0;
        out[name] = `median ${q(all, 0.5).toFixed(1)} ms, 99% ${q(all, 0.99).toFixed(1)}, worst ${q(all, 1).toFixed(1)}${jumps.length ? `; the ${jumps.length} jumps median ${q(jumps, 0.5).toFixed(1)}, worst ${q(jumps, 1).toFixed(1)}` : ''}; finding the moment ${q(finding, 0.99).toFixed(2)} ms; ${all.length} pictures`;
        await new Promise((r) => setTimeout(r));
      }
      held = false;
      return out;
    },
    /** The latest kept moment when Tap was lifted furthest. */
    tapped() { const h = live.history!; let best = 0, most = -1; for (let t = h.oldest; t < h.newest; t += 0.01) { const v = h.sample(t).tap; if (v >= most - 1e-6) { most = v; best = t; } } return { t: best, tap: most }; },
    stats: () => ({ cost: [...cost], gaps: [...gaps], frames, triangles: renderer.info.render.triangles, calls: renderer.info.render.drawCalls, adapter: adapter }),
    clear() { cost.length = gaps.length = 0; },
  } });
}
start().catch((e) => { console.error(e); $('status').textContent = `The demo couldn't start: ${e?.message ?? e}`; });
