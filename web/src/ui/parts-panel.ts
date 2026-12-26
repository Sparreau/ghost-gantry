// The parts view: the builds the catalog knows, what it says about each, and buttons to try one.
import { nameOf, own, worst, type Builds, type ConfigRow, type Finding, type Known, type Level, type Result } from '../app/builds';
import { el, put } from './dom';

export interface PartsState {
  builds: Builds | null;
  /** The build in the picture, and the one the simulator runs: null if it's none of these. */
  pictured: string; fitted: string | null;
  /** The slots the simulator says aren't the real printer's. */
  swapped: Record<string, string | null>;
  /** Is a simulator running, and can it swap parts? */
  live: boolean; can: boolean;
  /** The build whose picture is on its way. */
  busy: string | null;
  /** Nobody has built this printer. */
  design: boolean;
  /** What's being done by hand now, whether that can be given up, and why the last swap wasn't done. */
  hands: { busy: string | null; waiting: boolean; refused: string | null };
  model: (id: string) => { but?: string } | null;
}
/** What the simulator answers to a swap. */
export interface Swap { changed?: string[]; notes?: string[]; config?: { section: string; option: string | null; action: string; now: string | null; needs: string | null; why: string; known: Known | null }[] }
export interface PartsHooks { fit(id: string): void; /** Stops waiting for things to cool. */ giveUp(): void; look(id: string): void; close(): void }

const KNOWN: Record<Known, [string, string]> = {
  measured: ['Measured', 'Someone measured or looked at the real thing'], published: ['Published', "It's in the designer's own files or notes"],
  derived: ['Worked out', 'Worked out from the CAD or other facts'], guess: ['Guess', 'Nobody has confirmed this'],
};
const LEVELS: [Level, string][] = [['stop', "Doesn't fit"], ['warn', 'Warnings'], ['check', 'Check by hand'], ['info', 'Good to know']];
const DOES: Record<string, string> = { set: 'change', add: 'add', remove: 'remove', recalibrate: 'calibrate again', check: 'check' };

const known = (k: Known | null) => (k ? [el('span', { className: `known ${k}`, textContent: KNOWN[k][0], title: KNOWN[k][1] })] : []);

export class PartsPanel {
  readonly root = el('aside', { className: 'parts', hidden: true, 'aria-label': 'Parts' });
  private list = el('div', { className: 'builds', role: 'listbox', 'aria-label': 'Builds' });
  private body = el('div', { className: 'about' });
  private state: PartsState | null = null;
  private chosen = 'real';
  private drawn = '';
  /** What the simulator answered to the last swap, and for which build. */
  private swap: { id: string; answer: Swap } | null = null;
  /** The build that was last asked for. */
  private asked = '';
  private act = el('div', { className: 'actions' });
  private say = el('p', { className: 'say' });

  constructor(private hooks: PartsHooks) {
    this.root.append(el('header', {}, el('h2', { textContent: 'Parts' }), el('button', { type: 'button', className: 'plain', textContent: 'Close', onclick: () => hooks.close() })), this.list, this.body);
  }

  get open() { return !this.root.hidden; }
  set open(on: boolean) { this.root.hidden = !on; if (on && this.state) { if (this.state.fitted) this.chosen = this.state.fitted; this.update(this.state); } }

  showSwap(id: string, answer: Swap) { this.swap = { id, answer }; this.drawn = ''; if (this.state) this.update(this.state); }

  update(s: PartsState) {
    if (this.state?.builds !== s.builds) { this.drawn = ''; this.swap = null; this.chosen = s.fitted ?? 'real'; }
    this.state = s;
    if (this.root.hidden) return;
    const b = s.builds;
    if (!b) { this.list.replaceChildren(); this.body.replaceChildren(el('p', { textContent: "Nobody has checked this printer's parts yet." })); this.drawn = ''; return; }
    if (!b.get(this.chosen)) this.chosen = b.real.build.id;
    this.list.replaceChildren(...b.all.map((r) => {
      const id = r.build.id, on = id === this.chosen, w = r.build.trial ? worst(r) : 0;
      const tags = [id === s.fitted && s.live ? 'in the simulator' : '', id === s.pictured ? 'in the picture' : ''].filter(Boolean).join(', ');
      return el('button', { type: 'button', role: 'option', 'aria-selected': String(on), onclick: () => { this.chosen = id; this.update(this.state!); } },
        el('strong', { textContent: nameOf(r, s.design) }), el('span', { className: `mark w${w}`, textContent: r.build.trial ? sum(r) : own(s.design).what }), ...(tags ? [el('em', { textContent: tags[0].toUpperCase() + tags.slice(1) })] : []));
    }));
    const r = b.get(this.chosen)!, id = r.build.id;
    if (this.drawn !== id) { this.drawn = id; this.body.replaceChildren(...this.about(r)); this.body.scrollTop = 0; }
    this.buttons(r, s);
  }

  private buttons(r: Result, s: PartsState) {
    const id = r.build.id, model = s.model(id), busy = s.busy !== null || s.hands.busy !== null, real = !r.build.trial;
    const in3d = id === s.pictured, inSim = s.live && id === s.fitted;
    const fit = el('button', { type: 'button', className: 'primary', textContent: real ? own(s.design).back : 'Fit it to the simulator', disabled: busy || !s.can || !s.live || inSim || !r.verdict.buildable, onclick: () => { fit.disabled = true; this.asked = id; this.hooks.fit(id); } });
    const look = el('button', { type: 'button', textContent: s.busy !== null ? 'Changing the picture' : 'Only show it', disabled: busy || in3d || !model, title: 'Changes the picture and leaves the simulator as it is', onclick: () => this.hooks.look(id) });
    this.act.replaceChildren(fit, ...(s.hands.waiting ? [el('button', { type: 'button', textContent: 'Stop waiting', onclick: () => this.hooks.giveUp() })] : [look]));
    const refused = this.asked === id && !s.hands.busy ? s.hands.refused : null;
    const why = refused ?? (s.hands.busy ? `${s.hands.busy}.` : !s.live ? "The simulator isn't running, so this only changes the picture."
      : !s.can ? "This simulator is too old to swap parts. Stop it and start it again to update it."
      : !r.verdict.buildable ? "These parts don't go together, so the simulator won't take them."
      : inSim ? 'The simulator runs with these parts.' : '');
    put(this.say, [why, in3d ? model?.but ?? '' : !model ? 'It has no 3D model yet, so the picture stays as it is.' : ''].filter(Boolean).join(' ')); this.say.hidden = !this.say.textContent; this.say.classList.toggle('no', refused !== null);
  }

  private about(r: Result): HTMLElement[] {
    const out: HTMLElement[] = [], real = !r.build.trial;
    const part = (title: string, open: boolean, ...what: (Node | string)[]) => el('details', { open }, el('summary', { textContent: title }), ...what);
    out.push(el('div', { className: `verdict w${real ? 0 : worst(r)}` }, el('p', { textContent: r.verdict.text }), ...known(r.verdict.known)), this.act, this.say);

    const swap = this.swap?.id === r.build.id ? this.swap.answer : null;
    if (swap?.changed?.length) out.push(part('Different in the simulation now', true, lines(swap.changed)));
    if (swap?.notes?.length) out.push(part(`What the simulation doesn't know (${swap.notes.length})`, false, lines(swap.notes)));

    for (const [level, title] of LEVELS) {
      const found = r.findings.filter((f) => f.level === level); if (!found.length) continue;
      out.push(part(`${title} (${found.length})`, level === 'stop' || level === 'warn' || (real && level === 'check'), ...found.map((f) => finding(f))));
    }
    if (r.changes) {
      const room = new Set(r.clearance?.lines ?? []);
      out.push(part('What it takes', true, lines(r.changes.lines.filter((l) => !room.has(l)))));
    }
    if (r.clearance) out.push(part('Room to move', true, map(r), lines(r.clearance.lines)));
    const rows: ConfigRow[] = swap?.config ? swap.config.map((c) => ({ ...c, from: c.now, to: c.needs })) : r.config;
    if (rows.length && (r.build.trial || swap)) out.push(part(`Klipper's settings (${rows.length})`, false, el('p', { className: 'dim', textContent: "The simulator doesn't change Klipper's config. A real swap needs these." }), ...rows.map(setting)));
    return out;
  }
}

/** One line for the list. */
function sum(r: Result) {
  const n = (l: Level) => r.findings.filter((f) => f.level === l).length;
  if (worst(r) === 3) return "Doesn't go together";
  return [n('warn') ? `${n('warn')} warning${n('warn') > 1 ? 's' : ''}` : '', n('check') ? `${n('check')} to check` : ''].filter(Boolean).join(', ') || 'Nothing found';
}
const lines = (l: string[]) => el('ul', {}, ...l.map((t) => el('li', { textContent: t })));

function finding(f: Finding) {
  return el('article', { className: f.level }, el('h3', {}, f.title, ' ', ...known(f.known)), el('p', { textContent: f.why }),
    ...(f.check ? [el('p', { className: 'do' }, el('b', { textContent: 'Check ' }), f.check)] : []), ...(f.fix ? [el('p', { className: 'do' }, el('b', { textContent: 'Fix ' }), f.fix)] : []));
}

function setting(c: ConfigRow) {
  const from = c.from ?? '', to = c.to ?? '';
  return el('article', { className: 'setting' }, el('h3', {}, el('code', { textContent: `[${c.section}]${c.option ? ` ${c.option}` : ''}` }), ' ', el('span', { className: 'dim', textContent: DOES[c.action] ?? c.action }), ' ', ...known(c.known)),
    ...(from || to ? [el('p', { className: 'values' }, el('code', { textContent: from || 'not set' }), ...(to && to !== from ? [' → ', el('code', { textContent: to === '?' ? 'not known yet' : to })] : []))] : []),
    el('p', { textContent: c.why }));
}

/** Where the nozzle can go, seen from above with the doors at the bottom, and where something would touch. */
function map(r: Result) {
  const { x, y } = r.build.travel, w = x[1] - x[0], h = y[1] - y[0], N = 'http://www.w3.org/2000/svg';
  const make = (tag: string, at: Record<string, string | number>, text?: string) => { const e = document.createElementNS(N, tag); for (const [k, v] of Object.entries(at)) e.setAttribute(k, String(v)); if (text) e.textContent = text; return e; };
  const zones = (r.clearance?.pairs ?? []).flatMap((p) => (p.zones ?? []).map((z) => ({ ...z, name: p.name })));
  const svg = make('svg', { viewBox: `-14 -10 ${w + 28} ${h + 34}`, role: 'img', 'aria-label': zones.length ? `Something touches in ${zones.length} places` : 'Nothing touches anywhere the nozzle can go' });
  svg.append(make('rect', { x: 0, y: 0, width: w, height: h, rx: 3, class: 'bed' }));
  for (let k = 50; k < w; k += 50) svg.append(make('line', { x1: k, x2: k, y1: 0, y2: h, class: 'grid' }));
  for (let k = 50; k < h; k += 50) svg.append(make('line', { x1: 0, x2: w, y1: h - k, y2: h - k, class: 'grid' }));
  for (const z of zones) {
    // A strip 3 mm wide would be easy to miss.
    const zw = z.x[1] - z.x[0], zh = z.y[1] - z.y[0], wide = Math.max(zw, 7), tall = Math.max(zh, 7), right = z.x[0] - x[0] + zw / 2 > w / 2, back = z.y[0] - y[0] + zh / 2 > h / 2;
    const g = make('rect', { x: right ? z.x[1] - x[0] - wide : z.x[0] - x[0], y: back ? h - (z.y[1] - y[0]) : h - (z.y[0] - y[0]) - tall, width: wide, height: tall, class: 'zone' });
    g.append(make('title', {}, `Touches the ${z.name}: X ${z.x[0]} to ${z.x[1]}, Y ${z.y[0]} to ${z.y[1]}`)); svg.append(g);
  }
  svg.append(make('text', { x: w / 2, y: h + 18, class: 'label' }, `Front: ${w} x ${h} mm of travel`));
  return el('figure', { className: 'map' }, svg as unknown as HTMLElement, el('figcaption', { className: 'dim', textContent: zones.length ? 'Red: the toolhead would touch something here.' : 'Nothing touches anywhere the nozzle can go, as far as the CAD shows.' }));
}
