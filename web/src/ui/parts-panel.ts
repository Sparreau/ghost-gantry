// The parts view: every kind of part that can be swapped, its choices, and what the catalog says about the
// chosen one. A click on a choice swaps it, on the simulator if one runs, and in the picture if not.
import { own, worst, type Builds, type ConfigRow, type Finding, type Known, type Level, type Result } from '../app/builds';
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
  private list = el('div', { className: 'swaps' });
  /** What the list was last drawn from, so a click never lands on a button that's just been replaced. */
  private listed = '';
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
    if (!b) { this.list.replaceChildren(); this.listed = ''; this.body.replaceChildren(el('p', { textContent: "Nobody has checked this printer's parts yet." })); this.drawn = ''; return; }
    if (!b.get(this.chosen)) this.chosen = b.real.build.id;
    this.kinds(b, s);
    const r = b.get(this.chosen)!, id = r.build.id;
    if (this.drawn !== id) { this.drawn = id; this.body.replaceChildren(...this.about(r)); this.body.scrollTop = 0; }
    this.buttons(r, s);
  }

  /** The choices, by kind. Marked is what's fitted: a build can change more kinds than the one it's a choice for. */
  private kinds(b: Builds, s: PartsState) {
    const now = s.live ? s.fitted : s.pictured, has = now === null ? null : new Map((now === b.real.build.id ? [] : b.get(now)?.build.swap ?? []).map((x) => [x.kind, x.name]));
    const text = JSON.stringify([b.all.map((r) => r.build.id), now, s.busy, s.hands.busy, this.chosen, s.design]);
    if (text === this.listed) return;
    this.listed = text;
    const kinds = b.kinds, busy = s.busy !== null || s.hands.busy !== null;
    const focus = (document.activeElement as HTMLElement | null)?.dataset?.swap;
    this.list.replaceChildren(...(kinds.length ? kinds.map(({ kind, options }) => {
      const fitted = has?.get(kind), title = kind[0].toUpperCase() + kind.slice(1);
      const row = options.map((o) => {
        const r = b.get(o.id)!, real = !r.build.trial, on = has !== null && (real ? fitted === undefined && !(kind === 'other builds' && now !== o.id) : fitted === o.name || o.id === now);
        const what = real ? `${o.name}: ${own(s.design).back.toLowerCase()}` : [r.verdict.text, comes(r)].filter(Boolean).join(' ');
        return el('button', { type: 'button', 'aria-pressed': String(on), className: `${o.id === this.chosen ? 'read' : ''}`, 'data-swap': `${kind}/${o.id}`, disabled: busy, title: what, onclick: () => this.pick(o.id) },
          el('span', { className: `mark w${real ? 0 : worst(r)}` }), o.name);
      });
      // Something no choice here brings, such as the hotend that belongs to another toolhead.
      if (fitted !== undefined && !options.some((o) => o.name === fitted)) row.push(el('button', { type: 'button', 'aria-pressed': 'true', disabled: true, title: "It belongs to another part that's fitted" }, el('span', { className: 'mark w0' }), fitted));
      return el('div', { className: 'kind', role: 'group', 'aria-label': title }, el('h3', { textContent: title }), el('div', {}, ...row));
    }) : [el('p', { className: 'dim', textContent: 'No swaps have been worked out for this printer.' })]));
    if (focus) this.list.querySelector<HTMLElement>(`[data-swap="${focus}"]`)?.focus();
  }

  /** One click: the simulator gets the parts, and the picture follows. Without a simulator, only the picture changes. */
  private pick(id: string) {
    const s = this.state!, r = s.builds!.get(id)!;
    this.chosen = id;
    if (s.live && s.can && r.verdict.buildable) { if (id !== s.fitted) { this.asked = id; this.hooks.fit(id); } else if (id !== s.pictured) this.hooks.look(id); }
    else if (id !== s.pictured && s.model(id)) this.hooks.look(id);
    this.update(this.state!);
  }

  private buttons(r: Result, s: PartsState) {
    const id = r.build.id, model = s.model(id), busy = s.busy !== null || s.hands.busy !== null, real = !r.build.trial;
    const in3d = id === s.pictured, inSim = s.live && id === s.fitted, can = s.live && s.can && r.verdict.buildable;
    const button = (textContent: string, onclick: () => void, more = {}) => el('button', { type: 'button', textContent, disabled: busy, onclick, ...more });
    this.act.replaceChildren(
      ...(can && !inSim ? [button(real ? own(s.design).back : 'Fit it to the simulator', () => this.pick(id), { className: 'primary' })] : []),
      ...(s.hands.waiting ? [button('Stop waiting', () => this.hooks.giveUp(), { disabled: false })] : []),
      ...(!in3d && model && !s.hands.waiting ? [button('Only show it', () => this.hooks.look(id), { title: 'Changes the picture and leaves the simulator as it is' })] : []),
      ...(!real && (inSim || (!s.live && in3d)) ? [button(own(s.design).back, () => this.pick(s.builds!.real.build.id))] : []));
    this.act.hidden = !this.act.childElementCount;
    const refused = this.asked === id && !s.hands.busy ? s.hands.refused : null;
    const why = refused ?? (s.hands.busy ? `${s.hands.busy}.` : s.busy !== null ? 'Changing the picture.' : !s.live ? s.builds!.trials.length ? "The simulator isn't running, so this only changes the picture." : ''
      : !s.can ? "This simulator is too old to swap parts. Stop it and start it again to update it."
      : !r.verdict.buildable ? "These parts don't go together, so the simulator won't take them."
      : inSim ? 'The simulator runs with these parts.' : '');
    put(this.say, [why, in3d ? model?.but ?? '' : !model ? 'It has no 3D model yet, so the picture stays as it is.' : ''].filter(Boolean).join(' ')); this.say.hidden = !this.say.textContent; this.say.classList.toggle('no', refused !== null);
  }

  private about(r: Result): HTMLElement[] {
    const out: HTMLElement[] = [], real = !r.build.trial;
    const part = (title: string, open: boolean, ...what: (Node | string)[]) => el('details', { open }, el('summary', { textContent: title }), ...what);
    const verdict = r.clearance ? r.verdict.text : r.verdict.text.replace(/^Goes together\./, 'Passed the fit rules.');
    out.push(el('div', { className: `verdict w${real ? 0 : worst(r)}` },
      el('p', { textContent: verdict }),
      r.clearance ? null : el('p', { textContent: 'Clearance not checked. The fit rules do not test the full range of motion.' }),
      ...known(r.verdict.known)), this.act, this.say);

    if (!real) out.push(el('p', { className: 'sum', textContent: [comes(r), counts(r)].filter(Boolean).join(' ') }));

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
    if (rows.length && (r.build.trial || swap)) out.push(part(`Klipper's settings (${rows.length})`, true, el('p', { className: 'dim', textContent: "The simulator doesn't change Klipper's config. A real swap needs these." }), ...rows.map(setting)));
    return out;
  }
}

/** What else a build changes, besides what it's a choice for. */
function comes(r: Result) {
  const also = (r.build.swap ?? []).filter((x) => x.also).map((x) => `${x.name} ${x.kind}`), last = also.pop();
  return last ? `Comes with ${also.length ? `${also.join(', ')} and ` : ''}${last}.` : '';
}
/** How many of Klipper's settings it touches, and how much of what's said below is a guess. */
function counts(r: Result) {
  const does = (...what: string[]) => r.config.filter((c) => what.includes(c.action)).length, guesses = [...r.findings, ...r.config].filter((x) => x.known === 'guess').length;
  const set = does('set', 'add', 'remove'), again = does('recalibrate'), look = does('check');
  const todo = [set ? `${set} to change` : '', again ? `${again} to calibrate again` : '', look ? `${look} to check` : ''].filter(Boolean).join(', ');
  return `${todo ? `Klipper's settings: ${todo}.` : "None of Klipper's settings change."} ${guesses ? `${guesses} of the points below ${guesses > 1 ? 'are guesses' : 'is a guess'}.` : ''}`.trim();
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
