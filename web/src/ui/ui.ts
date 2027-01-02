// The page's controls: quiet, out of the way of the picture, and always clear that this is a
// simulation.
import { SimulationPanel, type SimCommand } from './simulation';
import type { Quality } from '../render/live';
import type { Part } from '../model/types';
import type { EnclosureState } from '../app/enclosure';
import type { FrameFinish } from '../materials/library';
import type { SimPrinter } from '../app/printers';
import { nameOf, own } from '../app/builds';
import type { ChangerFrame, Tool } from '../live/protocol.ts';
import type { View } from '../app/views';
import type { ColorMode, Legend } from '../scene/live-print';
import { clock, el, icon, put } from './dom';
import type { Reading } from '../app/readings';
import { ControlsPanel, type ControlsHooks, type ControlsState } from './controls-panel';
import type { ComparePanel } from '../compare/panel';
import { PartsPanel, type PartsState, type Swap } from './parts-panel';
import { Marks, QuickPanel, type QuickHooks, type QuickState } from './quick-panel';
import type { Mark } from '../quicklook/quick-look.ts';

export interface Look { main: string; accent: string; frame: FrameFinish }

export interface UiHooks {
  views: Record<string, View>;
  printers: SimPrinter[];
  choosePrinter(id: string): void;
  goTo(id: string): void;
  explode(amount: number): void;
  enclosure(state: EnclosureState): void;
  zoomTo(part: Part): void;
  setGhost(part: Part, on: boolean): void;
  isGhost(part: Part): boolean;
  clearGhosts(): void;
  setQuality(q: Quality): void;
  setLook(look: Look): void;
  setMood(name: string): void;
  setLeds(on: boolean): void;
  setCaseLight(on: boolean): void;
  /** The speaker, and how loud, 0 to 1. */
  setSound(on: boolean, volume: number): void;
  takePhoto(): void;
  leavePhoto(): void;
  savePhoto(): void;
  close(): void;
  togglePlay(): void;
  goLive(): void;
  /** 0 to 1 over the kept history. */
  seek(share: number): void;
  setSpeed(speed: number): void;
  simulation(args: SimCommand): void;
  inspect(t: number): void;
  nudge(seconds: number): void;
  colorBy(mode: ColorMode): void;
  /** Gives the simulator a build's parts, or only shows them. */
  fit(build: string): void;
  giveUp(): void;
  /** You've read where a job stopped. */
  dismiss(): void;
  look(build: string): void;
  /** `clear`: take the last print off the plate first. */
  print(file: File, clear: boolean): void;
  stopPrint(): void;
  /** The emergency stop, and the way back from it. */
  halt(): void;
  restart(): void;
  /** What's done by hand. */
  hands: Omit<ControlsHooks, 'close'>;
  /** The panel that compares the print with its model opened or closed. */
  comparing(on: boolean): void;
  quick: Omit<QuickHooks, 'close'>;
  /** The quick look panel opened or closed. */
  looking(on: boolean): void;
}

export interface UiStart { quality: Quality; look: Look; sound: { on: boolean; volume: number }; printer: string; compare: ComparePanel }

/** What the page knows about the moment it shows. */
export interface Status {
  state: string; stage: string; message: string; file: string; progress: number | null;
  layer: number | null; layers: number | null; z: number; speed: number;
  temps: { name: string; now: number; want: number }[];
  /** Null without a filament changer. */
  changer: ChangerFrame | null;
  /** What went wrong with it in the last minutes. */
  trouble: string | null;
  /** False once the simulator has stopped: these are the last numbers it sent. */
  linked: boolean;
  /** Simulated seconds per real second. Under 1, the PC can't keep up. */
  pace: number;
  /** Why Klipper has shut down, if it has. */
  down: string | null;
  /** Is Klipper on its way back, and can the simulator do an emergency stop? */
  restarting: boolean; canHalt: boolean;
  playback: { mode: 'live' | 'replay'; playing: boolean; speed: number; behind: number; share: number; span: number };
  /** A quick look, and not what the simulator is doing. `growing`: it's still being worked out. */
  quick: { growing: boolean; marks: Mark[] } | null;
}

const SPEEDS: [string, number][] = [['1×', 1], ['½×', 0.5], ['1/5×', 0.2], ['1/20×', 0.05], ['1/100×', 0.01]];
/** A whole print is hours long. */
const FAST: [string, number][] = [['600×', 600], ['60×', 60], ['10×', 10]];

/** Path left to the nozzle where the lanes' tubes meet: catalog/emu/changer.json's `tubes`. */
const SHARED_MM = 1044;

export class Ui {
  private card = el('aside', { className: 'card', hidden: true });
  private viewButtons = new Map<string, HTMLButtonElement>();
  private boxButtons = new Map<EnclosureState, HTMLButtonElement>();
  private seeThrough = el('div', { className: 'chip', hidden: true });
  private photo = el('div', { className: 'photo', hidden: true });
  private keyList = el('ul');
  private keyMode = el('select', { 'aria-label': 'Color the print by', title: 'Color the print by', onchange: () => this.hooks.colorBy(this.keyMode.value as ColorMode) },
    el('option', { value: 'tool', textContent: 'Filament color' }), el('option', { value: 'kind', textContent: 'Line type' }), el('option', { value: 'temperature', textContent: 'Temperature laid' }));
  private key = el('div', { className: 'legend', hidden: true }, this.keyMode, this.keyList);
  private corner = el('div', { className: 'corner' }, this.seeThrough, this.key);
  private bar = el('progress', { max: 1, value: 0 });
  private photoText = el('span', { className: 'status' });
  private shoot = el('button', { type: 'button', className: 'primary', textContent: 'Photo', title: 'Trace a photo of this moment. It takes a minute or two.' });
  private save = el('button', { type: 'button', textContent: 'Save PNG' });
  private live: HTMLElement[] = [];
  private tip = el('div', { className: 'tip', hidden: true });
  private slide: HTMLInputElement;
  private choose: HTMLSelectElement;
  private link = el('span', { className: 'link' });
  private offline = el('div', { className: 'offline', hidden: true });
  private mainsail = el('a', { className: 'button', target: '_blank', rel: 'noopener', textContent: 'Mainsail', title: "Opens the simulated printer's own Mainsail" });
  private colors!: { main: HTMLInputElement; accent: HTMLInputElement; frame: HTMLSelectElement };
  /** Says when what you see or what's simulated isn't the real printer. */
  private unreal = el('button', { type: 'button', className: 'unreal', hidden: true, title: 'Show the parts', onclick: () => this.openParts(true) });
  /** Says where a job stopped halfway, until it's read. */
  private halfway = el('button', { type: 'button', className: 'unreal', hidden: true, title: 'Click when you have read it', onclick: () => this.hooks.dismiss() });
  /** Says what was broken on purpose. */
  private broken = el('button', { type: 'button', className: 'unreal', hidden: true, title: 'Show the controls', onclick: () => this.openControls(true) });
  private parts: PartsPanel;
  private controls: ControlsPanel;
  private controlsButton = el('button', { type: 'button', className: 'button', textContent: 'Controls', title: 'Change the filament, take the print off, or break something', onclick: () => this.openControls(!this.controls.open) });
  private compare: HTMLElement;
  private compareButton = el('button', { type: 'button', className: 'button', textContent: 'Compare', title: 'Compare the print with the STL or 3MF it was made from', onclick: () => this.openCompare(!!this.compare.hidden) });
  private quick: QuickPanel;
  private quickButton = el('button', { type: 'button', className: 'button', textContent: 'Quick look', title: 'Work out a whole print ahead of time and play it back', onclick: () => this.openQuick(!this.quick.open) });
  private leaveQuick = el('button', { type: 'button', className: 'primary', textContent: 'Back to the printer', hidden: true, onclick: () => this.hooks.quick.leave() });
  private marks = new Marks((k) => this.hooks.seek(k));
  private partsButton = el('button', { type: 'button', className: 'button', textContent: 'Parts', title: 'What it is made of, and what other parts would change', onclick: () => this.openParts(!this.parts.open) });
  private note = el('div', { className: 'note', role: 'status', hidden: true });
  // Status.
  private job = el('div', { className: 'job' });
  private jobBar = el('progress', { max: 1, value: 0 });
  private facts = { progress: el('dd'), layer: el('dd'), speed: el('dd') };
  private temps = new Map<string, HTMLElement>();
  private tempList = el('dl', { className: 'temps' });
  private stopButton = el('button', { type: 'button', className: 'plain danger', textContent: 'Stop print', hidden: true });
  private haltButton = el('button', { type: 'button', className: 'plain danger', textContent: 'Emergency stop', title: 'Stops everything at once, as the button on a real printer does. Klipper needs a restart afterward.', onclick: () => this.hooks.halt() });
  private restartButton = el('button', { type: 'button', className: 'primary', hidden: true, onclick: () => this.hooks.restart() });
  private lanes = el('div', { className: 'lanes', hidden: true });
  private status = el('div', { className: 'numbers', hidden: true });
  // Playback.
  private playButton = el('button', { type: 'button', className: 'round', title: 'Pause (space)' });
  private time = el('input', { type: 'range', min: '0', max: '1', step: '0.0005', value: '1', 'aria-label': 'Time' });
  private when = el('span', { className: 'when' });
  private liveButton = el('button', { type: 'button', className: 'live', textContent: 'Live', title: 'Back to what the printer is doing now' });
  private speed = el('select', { 'aria-label': 'Playback speed', title: 'Playback speed' });
  readonly simulation: SimulationPanel;
  private reverse = el('button', { type: 'button', className: 'round', title: 'Play backward' }, icon('reverse'));
  private transport: HTMLElement;
  private dragging = false;

  constructor(root: HTMLElement, private hooks: UiHooks, start: UiStart) {
    this.choose = el('select', { 'aria-label': 'Simulated printer', onchange: () => hooks.choosePrinter(this.choose.value) }, ...hooks.printers.map((p) => el('option', { value: p.id, textContent: `SIM ${p.id}`, selected: p.id === start.printer })));
    this.simulation = new SimulationPanel(hooks.simulation, hooks.inspect);
    this.stopButton.onclick = () => this.askStop();
    const machine = el('section', { className: 'machine', 'aria-label': 'Simulated printer' },
      el('div', { className: 'who' }, el('span', { className: 'badge', textContent: 'SIMULATOR' }), this.link),
      this.choose, this.unreal, this.broken, this.halfway, this.status, this.simulation.root);
    this.controls = new ControlsPanel({ ...hooks.hands, close: () => this.openControls(false) });
    this.parts = new PartsPanel({ fit: hooks.fit, giveUp: hooks.giveUp, look: hooks.look, close: () => this.openParts(false) });
    this.quick = new QuickPanel({ ...hooks.quick, close: () => this.openQuick(false) });
    this.compare = start.compare.element; this.compare.hidden = true; start.compare.onclose = () => this.openCompare(false);
    this.status.append(this.job, this.jobBar,
      el('dl', { className: 'facts' }, el('dt', { textContent: 'Done' }), this.facts.progress, el('dt', { textContent: 'Layer' }), this.facts.layer, el('dt', { textContent: 'Speed' }), this.facts.speed),
      this.tempList, this.lanes, el('div', { className: 'stops' }, this.stopButton, this.haltButton, this.restartButton, this.leaveQuick));

    // Playback row.
    this.playButton.onclick = () => hooks.togglePlay();
    this.reverse.onclick = () => hooks.setSpeed(-Number(this.speed.value || 1));
    this.liveButton.onclick = () => hooks.goLive();
    this.speed.onchange = () => { hooks.setSpeed(Number(this.speed.value)); this.speed.blur(); };
    this.time.oninput = () => { this.dragging = true; hooks.seek(Number(this.time.value)); };
    this.time.onchange = () => { this.dragging = false; this.time.blur(); };
    const step = (name: 'stepBack' | 'stepOn', title: string, by: number) => el('button', { type: 'button', className: 'round', title, onclick: () => hooks.nudge(by) }, icon(name));
    this.transport = el('div', { className: 'transport', hidden: true }, this.reverse, step('stepBack', 'Back 10 ms (comma)', -0.01), this.playButton, step('stepOn', 'On 10 ms (period)', 0.01), el('div', { className: 'time' }, this.time, this.marks.root), this.when, this.speed, this.liveButton);

    // Views row.
    const views = this.viewRow; this.showViews(hooks.views);
    const box = el('div', { className: 'views box', role: 'group', 'aria-label': 'Enclosure' });
    for (const [id, text, title] of [['closed', 'Closed', 'Doors and panels closed'], ['open', 'Doors', 'Open the front doors'], ['off', 'Panels off', 'Take off the doors, the sides and the top']] as [EnclosureState, string, string][]) {
      const b = el('button', { type: 'button', textContent: text, title, onclick: () => { hooks.enclosure(id); this.markEnclosure(id); } });
      this.boxButtons.set(id, b); box.append(b);
    }
    this.slide = el('input', { type: 'range', min: '0', max: '1', step: '0.005', value: '0', id: 'explode', 'aria-label': 'Take apart', oninput: () => hooks.explode(Number(this.slide.value)) });
    const explode = el('label', { className: 'slider', htmlFor: 'explode' }, el('span', { textContent: 'Take apart' }), this.slide);
    const { shoot } = this; shoot.onclick = () => hooks.takePhoto();
    const dock = el('div', { className: 'dock' }, this.transport, el('div', { className: 'line' }, views, box, explode, this.speaker(start.sound), shoot));

    // Settings.
    const quality = el('select', { id: 'quality', onchange: () => hooks.setQuality(quality.value as Quality) },
      ...(['low', 'medium', 'high', 'ultra'] as Quality[]).map((q) => el('option', { value: q, textContent: q[0].toUpperCase() + q.slice(1), selected: q === start.quality })));
    const mood = el('select', { id: 'mood', onchange: () => hooks.setMood(mood.value) }, el('option', { value: 'day', textContent: 'Day' }), el('option', { value: 'evening', textContent: 'Evening' }));
    const leds = el('input', { type: 'checkbox', id: 'leds', checked: true, onchange: () => hooks.setLeds(leds.checked) });
    const inside = el('input', { type: 'checkbox', id: 'case-light', checked: true, onchange: () => hooks.setCaseLight(inside.checked) });
    const main = el('input', { type: 'color', id: 'main' }), accent = el('input', { type: 'color', id: 'accent' });
    const frame = el('select', { id: 'frame' }, el('option', { value: 'black', textContent: 'Black' }), el('option', { value: 'silver', textContent: 'Silver' }));
    this.colors = { main, accent, frame };
    main.oninput = accent.oninput = frame.onchange = () => hooks.setLook({ main: main.value, accent: accent.value, frame: frame.value as FrameFinish });
    this.showLook(start.look);
    const row = (id: string, label: string, control: HTMLElement) => el('div', { className: 'row' }, el('label', { htmlFor: id, textContent: label }), control);
    const settings = this.settings = el('details', { className: 'settings', ontoggle: () => { if (settings.open) this.openOnly('settings'); } }, el('summary', { className: 'button', textContent: 'Settings' }), el('div', { className: 'sheet' },
      row('quality', 'Quality', quality), row('mood', 'Light', mood), row('case-light', 'Case light', inside), row('leds', 'Toolhead LEDs', leds), row('main', 'Main plastic', main), row('accent', 'Accent plastic', accent), row('frame', 'Frame', frame)));

    const pick = el('input', { type: 'file', accept: '.gcode,.g,.gco', hidden: true, onchange: () => { const f = pick.files?.[0]; if (f) this.askPrint(f); pick.value = ''; } });
    this.printButton = el('button', { type: 'button', className: 'button', textContent: 'Print a file', title: 'Start a G-code file on the simulated printer', disabled: true, onclick: () => pick.click() });
    // In a narrow window the buttons fold into a menu, which closes as soon as one is chosen.
    const tools = el('div', { className: 'tools', id: 'tools' }, this.partsButton, this.controlsButton, this.compareButton, this.quickButton, this.printButton, pick, this.mainsail, settings);
    const menu = el('button', { type: 'button', className: 'button menu', textContent: 'Menu' });
    const top = el('div', { className: 'top' }, menu, tools), unfold = (on: boolean) => { top.classList.toggle('open', on); menu.setAttribute('aria-expanded', String(on)); if (!on) settings.open = false; };
    menu.onclick = () => unfold(!top.classList.contains('open')); menu.setAttribute('aria-expanded', 'false'); menu.setAttribute('aria-controls', 'tools');
    tools.addEventListener('click', (e) => { if (!settings.contains(e.target as Node)) unfold(false); });
    // What stands above the bottom bar has to know how tall it is.
    new ResizeObserver(() => { if (dock.offsetHeight) document.documentElement.style.setProperty('--dock', `${dock.offsetHeight}px`); }).observe(dock);

    this.save.onclick = () => hooks.savePhoto();
    this.photo.append(el('span', { className: 'badge', textContent: 'SIMULATOR' }), el('div', { className: 'line' }, this.photoText, this.bar), el('div', { className: 'line' }, this.save, el('button', { type: 'button', textContent: 'Back to live', onclick: () => hooks.leavePhoto() })));
    this.live = [machine, dock, top, this.card, this.corner, this.parts.root, this.controls.root, this.compare, this.quick.root];
    root.append(machine, dock, top, this.corner, this.card, this.parts.root, this.controls.root, this.compare, this.quick.root, this.offline, this.note, this.ask, this.photo, this.tip);
    this.playing(true); this.modeOf(false);
    addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { if (!this.ask.open) this.escape(); return; }
      const t = e.target as HTMLElement; if (/^(SELECT|TEXTAREA)$/.test(t.tagName) || (t.tagName === 'INPUT' && (t as HTMLInputElement).type !== 'range')) return;
      if (this.photo.hidden && !this.transport.hidden) {
        if (e.key === ' ' && t.tagName !== 'BUTTON') { hooks.togglePlay(); e.preventDefault(); }
        if (e.key === ',') hooks.nudge(-0.01); if (e.key === '.') hooks.nudge(0.01);
      }
    });
    addEventListener('pointerdown', (e) => { if (settings.open && !settings.contains(e.target as Node)) settings.open = false; if (!top.contains(e.target as Node)) unfold(false); });
  }
  private printButton: HTMLButtonElement;
  /** A button, and how loud while it's on. Browsers keep a page silent until it's clicked or a key is pressed. */
  private speaker(start: { on: boolean; volume: number }) {
    let on = start.on;
    const loud = el('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(start.volume), 'aria-label': 'Volume', oninput: () => this.hooks.setSound(on, Number(loud.value)) });
    const button = el('button', { type: 'button', className: 'round', onclick: () => { on = !on; show(); this.hooks.setSound(on, Number(loud.value)); } });
    const show = () => { loud.hidden = !on; button.replaceChildren(icon(on ? 'loud' : 'quiet')); button.setAttribute('aria-pressed', String(on)); button.setAttribute('aria-label', 'Sound'); button.title = on ? 'Turn the sound off' : "Hear the motors and fans. Their pitch is real, their loudness is a guess."; };
    const box = el('div', { className: 'slider sound', role: 'group', 'aria-label': 'Sound' }, button, loud); show();
    if (on) for (const what of ['pointerdown', 'keydown'] as const) addEventListener(what, () => { if (on) this.hooks.setSound(true, Number(loud.value)); }, { once: true });
    return box;
  }
  private settings: HTMLDetailsElement;
  private ask = el('dialog', { className: 'ask', 'aria-labelledby': 'question' });

  /** Asks before something is started or stopped. */
  private confirm(title: string, text: string, yes: string, go: () => void, other?: { text: string; go: () => void }) {
    this.ask.replaceChildren(el('h2', { id: 'question', textContent: title }), el('p', { textContent: text }), el('div', { className: 'actions' },
      el('button', { type: 'button', textContent: 'Cancel', onclick: () => this.ask.close() }),
      other ? el('button', { type: 'button', textContent: other.text, onclick: () => { this.ask.close(); other.go(); } }) : null,
      el('button', { type: 'button', className: 'primary', textContent: yes, onclick: () => { this.ask.close(); go(); } })));
    this.ask.showModal();
  }
  private plateFull = false;
  private askPrint(f: File) {
    const size = f.size > 1e6 ? `${(f.size / 1e6).toFixed(1)} MB` : `${Math.ceil(f.size / 1e3)} KB`;
    if (this.plateFull) {
      this.confirm(`Print ${f.name}?`, `The last print is still on the simulated ${this.choose.value}'s plate, so the nozzle would run into it. Taking it off waits until the bed has cooled. No real printer is involved.`,
        'Take it off, then print', () => this.hooks.print(f, true), { text: 'Print on top of it', go: () => this.hooks.print(f, false) }); return;
    }
    this.confirm(`Print ${f.name}?`, `${size}. It starts on the simulated ${this.choose.value}. No real printer is involved.`, 'Start print', () => this.hooks.print(f, false), { text: 'Quick look first', go: () => { this.openQuick(true); this.hooks.quick.make(f); } });
  }
  private askStop() { this.confirm('Stop this print?', `The simulated ${this.choose.value} cancels it, as Mainsail's cancel button would.`, 'Stop print', () => this.hooks.stopPrint()); }

  /** What the print's colors mean, in the corner, while there's a print. */
  showLegend(on: boolean, l: Legend, tools: Record<string, Tool>) {
    this.key.hidden = !on; if (!on) return;
    const text = JSON.stringify([l, l.mode === 'tool' ? tools : 0]); if (this.key.dataset.key === text) return; this.key.dataset.key = text;
    const line = (color: string, name: string) => { const i = el('i'); i.style.background = color; return el('li', {}, i, name); };
    if (l.mode === 'temperature') {
      const bar = el('i', { className: 'ramp' }); bar.style.background = `linear-gradient(to right, ${l.colors.join()})`;
      this.keyList.replaceChildren(el('li', { className: 'range' }, bar, el('span', { textContent: `${l.range[0]}°` }), el('span', { textContent: `${l.range[1]}°` }))); return;
    }
    if (l.mode === 'kind') { this.keyList.replaceChildren(...l.kinds.map((k) => line(k.color, k.name[0].toUpperCase() + k.name.slice(1)))); return; }
    const all = Object.entries(tools); this.keyList.replaceChildren(...all.map(([n, t]) => line(t.color, all.length > 1 ? `T${n} ${t.material}` : t.material)));
  }

  openParts(on: boolean) { this.openOnly(on ? 'parts' : null); }
  openControls(on: boolean) { this.openOnly(on ? 'controls' : null); }
  openCompare(on: boolean) { this.openOnly(on ? 'compare' : null); }
  openQuick(on: boolean) { this.openOnly(on ? 'quick' : null); }
  /** Panels take each other's place, so none ever covers another. */
  private openOnly(which: 'parts' | 'controls' | 'compare' | 'quick' | 'settings' | null) {
    const compared = !this.compare.hidden, looked = this.quick.open;
    this.parts.open = which === 'parts'; this.controls.open = which === 'controls'; this.settings.open = which === 'settings';
    this.compare.hidden = which !== 'compare'; this.quick.open = which === 'quick';
    for (const [b, on] of [[this.partsButton, this.parts.open], [this.controlsButton, this.controls.open], [this.compareButton, !this.compare.hidden], [this.quickButton, this.quick.open]] as const) b.setAttribute('aria-pressed', String(on));
    this.makeRoom(); if (compared === this.compare.hidden) this.hooks.comparing(!compared); if (looked !== this.quick.open) this.hooks.looking(!looked);
  }
  /** Closes what's in front: the photo, then the settings, then the card of a chosen part, then the open panel. */
  private escape() {
    if (!this.photo.hidden) this.hooks.leavePhoto();
    else if (this.settings.open || (this.card.hidden && this.anyOpen)) this.openOnly(null);
    else this.hooks.close();
  }
  /** The part's card stands beside an open panel. */
  private makeRoom() { document.body.classList.toggle('with-parts', this.anyOpen); }
  private get anyOpen() { return this.parts.open || this.controls.open || !this.compare.hidden || this.quick.open; }
  showControls(s: ControlsState) {
    this.controls.update(s); this.plateFull = s.live && s.print;
    const half = s.halfway; this.halfway.hidden = !half;
    if (half && this.halfway.dataset.key !== half) { this.halfway.dataset.key = half; this.halfway.replaceChildren(el('strong', { textContent: 'Stopped halfway' }), el('span', { textContent: half })); }
    const broken = s.faults.filter((f) => f.on).map((f) => f.title); this.broken.hidden = !broken.length;
    const text = `${broken.join('. ')}.`; if (broken.length && this.broken.dataset.key !== text) { this.broken.dataset.key = text; this.broken.replaceChildren(el('strong', { textContent: 'Broken on purpose' }), el('span', { textContent: text })); }
  }
  /** The list of quick looks, and all about the one that's shown. */
  showQuicks(s: QuickState) { this.quick.update(s); }
  /** In place of the link, while a quick look is shown. */
  showQuickLook(status: 'connecting' | 'live' | 'offline', known: boolean) {
    this.simulation.update();
    this.link.className = `link ${status === 'connecting' ? 'wait' : 'quick'}`; this.link.title = ''; put(this.link, status === 'connecting' ? 'Opening' : 'Quick look');
    this.offline.hidden = true; delete this.offline.dataset.command;
    this.transport.hidden = !known; this.status.hidden = false; this.told = true;
    if (!known) { this.job.dataset.key = ''; this.job.replaceChildren(el('strong', { textContent: status === 'connecting' ? 'Getting ready' : 'Nothing to show' })); for (const n of [this.jobBar, this.facts.progress, this.facts.layer, this.facts.speed]) { n.hidden = true; if (n !== this.jobBar) (n.previousElementSibling as HTMLElement).hidden = true; } this.stopButton.hidden = this.haltButton.hidden = this.restartButton.hidden = true; this.clearTemps(); }
    this.modeOf(true);
  }
  private recording = false;
  /** Sets the controls up for a whole print, or for the printer as it runs. */
  private modeOf(quick: boolean) {
    this.leaveQuick.hidden = !quick; this.controlsButton.disabled = this.printButton.disabled = quick; if (quick) this.mainsail.classList.add('disabled');
    if (quick && this.controls.open) this.openOnly(null);
    if (this.recording === quick && this.speed.options.length) return; this.recording = quick; this.clearTemps();
    this.speed.replaceChildren(...[...(quick ? FAST : []), ...SPEEDS].map(([t, v]) => el('option', { value: String(v), textContent: t }))); this.speed.value = '1';
    this.transport.classList.toggle('whole', quick); if (!quick) this.marks.show([]);
    put(this.liveButton, quick ? 'End' : 'Live'); this.liveButton.title = quick ? 'To the end of the print' : 'Back to what the printer is doing now';
  }
  private clearTemps() { this.temps.clear(); this.tempList.replaceChildren(); }
  showSwap(build: string, answer: Swap) { this.parts.showSwap(build, answer); }
  showParts(s: PartsState) {
    this.parts.update(s);
    const real = s.builds?.real.build.id ?? 'real', name = (id: string) => { const r = s.builds?.get(id); return r ? (id === real ? own(s.design).its : nameOf(r)) : id; };
    const runs = s.live && s.fitted !== real, drawn = s.pictured !== (s.live ? s.fitted ?? real : real);
    const some = Object.entries(s.swapped).map(([slot, part]) => `${slot.replace(/-/g, ' ')}: ${part ?? 'nothing'}`).join(', ');
    this.unreal.hidden = !runs && !drawn && !s.busy; if (this.unreal.hidden) return;
    this.unreal.replaceChildren(el('strong', { textContent: own(s.design).not }),
      el('span', { textContent: [runs ? `Fitted: ${s.fitted ? name(s.fitted) : some}.` : '', s.busy ? `The picture is changing to ${name(s.busy)}.` : drawn ? `The picture shows ${name(s.pictured)}.` : ''].filter(Boolean).join(' ') }));
  }

  /** A short message that goes away, or stays until the next one. */
  say(text: string | null, stay = false) {
    clearTimeout(this.noteTimer); this.note.hidden = !text; if (text) put(this.note, text);
    if (text && !stay) this.noteTimer = setTimeout(() => { this.note.hidden = true; }, 7000) as unknown as number;
  }
  private noteTimer = 0;

  showPrinter(p: SimPrinter) { delete this.offline.dataset.command; this.told = false; this.choose.value = p.id; this.mainsail.href = p.mainsail; document.title = `SIM ${p.id}`; }
  showLook(l: Look) { this.colors.main.value = l.main; this.colors.accent.value = l.accent; this.colors.frame.value = l.frame; }

  /** The link to the simulator. `command` starts one, and is shown while there's none. */
  showLink(status: 'connecting' | 'live' | 'offline', known: boolean, name: string, start: string | (() => Promise<void>)) {
    // While there's none, the page keeps trying every few seconds. Saying so each time would flicker.
    this.modeOf(false);
    if (status !== 'live') this.simulation.update();
    const on = status === 'live', waiting = status === 'connecting' && this.offline.hidden;
    this.link.className = `link ${on ? 'on' : waiting ? 'wait' : 'off'}`;
    put(this.link, on ? 'Running' : waiting ? 'Connecting' : 'Not running');
    this.transport.hidden = !known; this.status.hidden = !known || !this.told;
    this.printButton.disabled = !on; this.mainsail.classList.toggle('disabled', !on);
    this.offline.hidden = status !== 'offline' && !(status === 'connecting' && !this.offline.hidden);
    if (this.offline.hidden) return;
    const command = typeof start === 'string' ? start : 'button';
    const code = el('code', { textContent: command });
    const copy = el('button', { type: 'button', textContent: 'Copy', onclick: () => { void navigator.clipboard.writeText(command).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); }); } });
    const key = JSON.stringify([name, command, known]);
    if (this.offline.dataset.command === key) return;
    this.offline.dataset.command = key;
    if (typeof start !== 'string') {
      const go = el('button', { type: 'button', textContent: 'Start', onclick: () => { go.disabled = true; go.textContent = 'Starting'; start().catch((e) => this.say(e.message)).finally(() => setTimeout(() => { go.disabled = false; go.textContent = 'Start'; }, 8000)); } });
      this.offline.replaceChildren(el('strong', { textContent: known ? `SIM ${name} stopped` : `SIM ${name} isn't running` }),
        el('span', { textContent: known ? 'You can still play back what it did.' : 'You see the printer standing still.' }), el('div', { className: 'command' }, go));
      return;
    }
    this.offline.replaceChildren(el('strong', { textContent: known ? `SIM ${name} stopped` : `SIM ${name} isn't running` }),
      el('span', { textContent: known ? 'You can still play back what it did. To start it again, run this in the project folder:' : 'You see the printer standing still. To start it, run this in the project folder:' }), el('div', { className: 'command' }, code, copy));
  }

  private playing(on: boolean) { if (this.playButton.dataset.on === String(on)) return; this.playButton.dataset.on = String(on); this.playButton.title = on ? 'Pause (space)' : 'Play (space)'; this.playButton.replaceChildren(icon(on ? 'pause' : 'play')); }

  /** Whether there's anything to say about the printer yet. */
  private told = false;

  update(s: Status) {
    if (!this.told) { this.told = true; this.status.hidden = this.transport.hidden; }
    const words: Record<string, string> = { standby: 'Ready', printing: 'Printing', paused: 'Paused', complete: 'Finished', cancelled: 'Canceled', error: 'Stopped with an error', unknown: 'Starting' };
    // A print's first moves are its start macro: heating, homing, leveling.
    const starting = s.state === 'printing' && (s.layer === null || (s.progress ?? 0) < 0.0005);
    const doing = s.down !== null ? 'Klipper has stopped' : s.restarting ? 'Klipper is restarting' : s.stage && (starting || (s.state !== 'printing' && s.state !== 'paused')) ? s.stage : words[s.state] ?? s.state;
    // Happy Hare says "T1 > T0" while it changes the filament, and "< T3" once it has taken it out.
    const change = /^(?:T\d+ )?([<>]) (T\d+)$/.exec(s.message), file = s.file.replace(/^.*\//, ''), message = s.down ?? (change ? (change[1] === '>' ? `Changing to ${change[2]}` : `${change[2]} was unloaded`) : s.message), bad = s.down !== null || /error|paused/.test(s.state);
    if (this.job.dataset.key !== doing + file + message) {
      this.job.dataset.key = doing + file + message;
      this.job.replaceChildren(el('strong', { textContent: doing }), ...(file ? [el('span', { textContent: file, title: file })] : []), ...(message ? [el('em', { className: bad ? '' : 'soft', textContent: message })] : []));
    }
    const busy = s.state === 'printing' || s.state === 'paused';
    // A canceled print's progress goes back to nothing, which says nothing.
    const shows = !!file && s.state !== 'cancelled';
    this.jobBar.hidden = !shows; if (s.progress !== null) this.jobBar.value = s.progress;
    for (const [f, on] of [[this.facts.progress, shows && s.progress !== null], [this.facts.layer, !!file && s.layer !== null], [this.facts.speed, s.state !== 'unknown']] as [HTMLElement, boolean][]) for (const n of [f, f.previousElementSibling as HTMLElement]) n.hidden = !on;
    put(this.facts.progress, file && s.progress !== null ? `${(s.progress * 100).toFixed(1)}%` : '–');
    put(this.facts.layer, s.layer === null ? '–' : s.layers ? `${s.layer} of ${s.layers}` : String(s.layer));
    put(this.facts.speed, `${Math.round(s.speed)} mm/s`);
    this.stopButton.hidden = !busy || this.printButton.disabled || s.down !== null;
    this.haltButton.hidden = !s.linked || !s.canHalt || s.down !== null || s.restarting;
    this.restartButton.hidden = !s.linked || (s.down === null && !s.restarting); this.restartButton.disabled = s.restarting; put(this.restartButton, s.restarting ? 'Restarting' : 'Restart Klipper');
    for (const t of s.temps) {
      let n = this.temps.get(t.name);
      if (!n) { n = el('dd'); this.temps.set(t.name, n); this.tempList.append(el('dt', { textContent: t.name }), n); }
      const now = `${t.now.toFixed(0)}°`, want = t.want > 0 ? `${t.want.toFixed(0)}°` : 'off';
      if (n.dataset.key !== now + want) { n.dataset.key = now + want; n.replaceChildren(el('b', { textContent: now }), el('span', { textContent: want })); n.classList.toggle('hot', t.now > 45); }
    }
    this.showLanes(s.changer, s.trouble);
    const p = s.playback, live = p.mode === 'live', over = live && !s.linked, whole = s.quick;
    this.status.classList.toggle('old', over); this.liveButton.disabled = !s.linked || (!!whole && !live && p.behind <= 0);
    this.playing(p.playing && !over);
    if (!this.dragging) this.time.value = String(live ? 1 : p.share);
    this.time.style.setProperty('--at', `${(live ? 1 : Number(this.time.value)) * 100}%`);
    if (whole) { put(this.when, `${clock(p.span - p.behind)} of ${clock(p.span)}${whole.growing ? ' so far' : ''}`); this.marks.show(whole.marks); }
    else put(this.when, `${over ? 'The end' : live ? 'Now' : `${p.behind < 10 ? p.behind.toFixed(2) : clock(p.behind)}${p.behind < 10 ? ' s' : ''} ago`}${s.layer === null ? '' : `, layer ${s.layer}`}`);
    this.liveButton.setAttribute('aria-pressed', String(live && s.linked));
    if (s.linked && !whole) {
      // Two limits, so that it doesn't come and go when the pace is near one of them
      const slow = s.pace < (this.link.classList.contains('slow') ? 0.95 : 0.9);
      this.link.classList.toggle('slow', slow);
      put(this.link, slow ? `Running at ${s.pace.toFixed(1)}×` : 'Running');
      this.link.title = slow ? "This PC can't keep up right now, so the simulated printer runs slower than a real one. The print isn't affected." : '';
    }
    this.reverse.setAttribute('aria-pressed', String(p.speed < 0 && p.playing));
    const speed = String(Math.abs(p.speed)); if (this.speed.value !== speed && document.activeElement !== this.speed) this.speed.value = speed;
  }

  private viewRow = el('nav', { className: 'views', 'aria-label': 'Views' });
  /** The buttons for these. */
  showViews(views: Record<string, View>) {
    const on = [...this.viewButtons].find(([, b]) => b.getAttribute('aria-pressed') === 'true')?.[0] ?? null;
    this.viewButtons = new Map(Object.entries(views).map(([id, v]) => [id, el('button', { type: 'button', textContent: v.label, onclick: () => this.hooks.goTo(id) })]));
    this.viewRow.replaceChildren(...this.viewButtons.values()); this.markView(on);
  }
  /** The changer's lanes: what each holds, and which one the extruder has. */
  private showLanes(c: ChangerFrame | null, trouble: string | null) {
    this.lanes.hidden = !c; if (!c) return;
    // The lane whose filament is past the junction, where only one fits, or in the extruder.
    const out = c.lanes.findIndex((l) => l.tip !== null && l.tip < SHARED_MM), at = c.engaged ?? (out < 0 ? null : out), key = JSON.stringify([at, c.engaged, trouble, c.lanes.map((l) => [l.color, l.material, l.left === undefined ? null : Math.round(l.left / 1000), l.tip === null])]);
    if (this.lanes.dataset.key === key) return; this.lanes.dataset.key = key;
    const holds = (i: number) => { const l = c.lanes[i], left = l.left === undefined ? '' : `, ${Math.round(l.left / 1000)} m left`; return l.material ? `${l.material}${left}` : 'empty'; };
    this.lanes.replaceChildren(
      el('ol', {}, ...c.lanes.map((l, i) => { const li = el('li', { className: `${i === at ? 'on' : ''}${l.tip === null ? ' none' : ''}`, title: `Lane ${i + 1}: ${holds(i)}` }); li.style.background = l.tip === null ? '' : l.color ?? ''; return li; })),
      el('p', {}, at === null ? 'No lane is in the extruder' : `Lane ${at + 1}${c.engaged === null ? ' on its way' : ''}, ${holds(at)}`), ...(trouble ? [el('p', { className: 'bad', textContent: trouble })] : []));
  }

  markView(id: string | null) { for (const [k, b] of this.viewButtons) b.setAttribute('aria-pressed', String(k === id)); }
  markEnclosure(id: EnclosureState) { for (const [k, b] of this.boxButtons) b.setAttribute('aria-pressed', String(k === id)); }
  showApart(k: number) { this.slide.value = String(k); }

  showCard(part: Part | null) {
    this.card.hidden = !part;
    if (!part) return;
    const mm = part.size.toArray().map((v) => (v * 1000).toFixed(1)).join(' × ');
    const line = (k: string, v: string) => [el('dt', { textContent: k }), el('dd', { textContent: v })];
    const ghost = this.hooks.isGhost(part);
    this.now.replaceChildren(); this.now.hidden = true;
    this.card.replaceChildren(
      el('h2', { textContent: part.title }), this.now,
      el('dl', {}, ...line('Material', part.materialLabel || 'Not known yet'), ...line('Size', `${mm} mm`), ...line('Source', part.source), ...line('License', part.license), ...(part.note ? line('Note', part.note) : [])),
      el('div', { className: 'actions' },
        el('button', { type: 'button', textContent: 'Zoom in', onclick: () => this.hooks.zoomTo(part) }),
        el('button', { type: 'button', textContent: ghost ? 'Make solid' : 'See through', onclick: () => this.hooks.setGhost(part, !ghost) }),
        el('button', { type: 'button', className: 'plain', textContent: 'Close', onclick: () => this.hooks.close() })));
  }

  /** What the chosen part is doing now. */
  private now = el('dl', { className: 'now', hidden: true });
  showReadings(all: Reading[]) {
    this.now.hidden = !all.length;
    if (this.now.childElementCount !== all.length * 2) this.now.replaceChildren(...all.flatMap(() => [el('dt'), el('dd')]));
    all.forEach((r, i) => { put(this.now.children[i * 2] as HTMLElement, r.label); const v = this.now.children[i * 2 + 1] as HTMLElement; put(v, r.value); v.classList.toggle('bad', !!r.bad); });
  }

  showGhosts(n: number) {
    this.seeThrough.hidden = n === 0;
    if (n) this.seeThrough.replaceChildren(el('span', { textContent: `${n} ${n === 1 ? 'part' : 'parts'} see-through` }), el('button', { type: 'button', className: 'plain', textContent: 'Make all solid', onclick: () => this.hooks.clearGhosts() }));
  }

  showTip(text: string | null, x = 0, y = 0) {
    this.tip.hidden = !text;
    if (text) { this.tip.textContent = text; this.tip.style.transform = `translate(${Math.min(x + 14, innerWidth - 240)}px, ${y + 18}px)`; }
  }

  photoMode(on: boolean) {
    for (const n of this.live) n.classList.toggle('away', on);
    this.offline.classList.toggle('away', on);
    this.photo.hidden = !on; this.save.disabled = true; this.bar.value = 0;
    if (on) this.photoText.textContent = 'Getting ready: 10 to 30 seconds';
  }

  /** `left` and `took` are in seconds. */
  photoProgress(stage: string, share: number, left: number | null, took: number | null) {
    this.bar.value = share;
    const round = (s: number) => (s < 10 ? Math.ceil(s) : s < 60 ? Math.ceil(s / 5) * 5 : Math.ceil(s / 10) * 10), said = (s: number) => { const r = round(s); return r < 60 ? `${r} s` : `${Math.floor(r / 60)} min${r % 60 ? ` ${r % 60} s` : ''}`; };
    this.photoText.textContent = stage !== 'rendering' ? 'Getting ready: 10 to 30 seconds'
      : took !== null ? `Finished in ${said(took)}` : `Tracing light, ${Math.round(share * 100)}%${left === null ? '' : `, about ${said(left)} left`}`;
    this.save.disabled = share < 0.02;
    if (took !== null) this.shoot.title = `Trace a photo of this moment. The last one took ${said(took)}.`;
  }

  hideAll(on: boolean) { document.body.classList.toggle('bare', on); }
}
