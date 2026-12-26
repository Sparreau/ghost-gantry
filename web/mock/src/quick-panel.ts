// The demo's panel for quick looks: which one, making a new one, and what there is to say about it.
import { cancelQuickLook, makeQuickLook, quickLookJob, quickLooks, type QuickInfo, type QuickLook } from '../../src/quicklook/index.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: object = {}, ...inside: (Node | string)[]): HTMLElementTagNameMap[K] => { const e = document.createElement(tag); Object.assign(e, props); e.append(...inside); return e; };

export const clock = (s: number) => { const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, q = Math.floor(s) % 60; return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(q).padStart(2, '0')}`; };
const open = (printer: string, name: string) => { const q = new URLSearchParams(location.search); q.set('quick', `${printer}/${name}`); location.search = q.toString(); };

export class QuickPanel {
  readonly element = el('div', { id: 'quick' });
  private readonly facts = el('div', { className: 'facts' });
  private readonly busy = el('div', { className: 'busy' });
  private readonly texts = el('div', { className: 'texts' });
  private readonly track: HTMLElement;
  private readonly printer: string;

  constructor(printer: string, track: HTMLElement) {
    this.printer = printer; this.track = track;
    const pick = el('input', { type: 'file', accept: '.gcode,.gco,.g', hidden: true }), list = el('select', { title: 'Quick looks' });
    const make = el('button', { textContent: 'Quick look at a file\u2026', onclick: () => pick.click() });
    pick.onchange = () => { const f = pick.files?.[0]; pick.value = ''; if (f) void this.make(f); };
    this.element.append(this.facts, this.busy, this.texts, el('div', { className: 'pick' }, list, make, pick));
    list.onchange = () => open(this.printer, list.value);
    void quickLooks(printer).then((i) => {
      for (const n of new Set([...(i.making ? [i.making] : []), ...i.results.map((r) => r.name)])) list.append(new Option(n === i.making ? `${n} (being made)` : n, n, false, n === new URLSearchParams(location.search).get('quick')?.split('/')[1]));
    });
    void quickLookJob().then((j) => { if (j && (j.stage === 'preparing' || j.stage === 'working')) this.working(`Making ${j.file}`); }).catch(() => {});
  }

  /** Makes a quick look of a file, and opens it as soon as there's something to see. */
  async make(file: File): Promise<void> {
    const words = { receiving: 'Sending', preparing: 'Preparing', working: 'Making', done: 'Made', failed: 'Failed', canceled: 'Canceled' };
    try { open(this.printer, await makeQuickLook(this.printer, file, file.name, { onStage: (stage, sent) => this.working(`${words[stage]} ${file.name}${stage === 'receiving' ? `, ${Math.round(sent * 100)}%` : ''}`) })); }
    catch (e) { this.busy.replaceChildren(e instanceof Error ? e.message : String(e)); }
  }

  private working(text: string, share?: number): void {
    const had = this.busy.querySelector('span');
    if (had) had.textContent = text; else this.busy.replaceChildren(el('span', { textContent: text }), el('progress'), el('button', { textContent: 'Cancel', onclick: () => void cancelQuickLook() }));
    const bar = this.busy.querySelector('progress')!; if (share === undefined) bar.removeAttribute('value'); else bar.value = share;
  }

  error(message: string): void { this.busy.replaceChildren(message); }

  show(info: QuickInfo, look: QuickLook): void {
    this.facts.replaceChildren(el('b', { textContent: info.file }), `${clock(info.seconds)} of printing, ${info.layers.length.toLocaleString('en-US')} layers, ${info.beads.toLocaleString('en-US')} beads`);
    if (info.making) this.working(info.making.share ? `Being made, ${Math.round(info.making.share * 100)}% after ${clock(info.making.seconds)}${info.making.quiet > 30 ? `. Nothing new for ${Math.round(info.making.quiet)} s` : ''}` : 'Getting ready', info.making.share || undefined);
    else if (info.loaded < 1) this.busy.replaceChildren(`Reading, ${Math.round(info.loaded * 100)}%`); else this.busy.replaceChildren();
    const line = (className: string, text: string, t?: number) => { const p = el('p', { className }); if (t !== undefined) p.append(el('button', { textContent: clock(t), onclick: () => { look.playback.seek(t); look.playback.pause(); } })); p.append(text); return p; };
    const end = info.stopped, stretches = info.skipped.filter((s) => s.to > s.from), moments = info.skipped.length - stretches.length;
    this.texts.replaceChildren(
      ...(end ? [line('stopped', end.text, end.t)] : []), ...info.older.map((t) => line('older', t)),
      ...info.problems.filter((p) => !end || p.t !== end.t).map((p) => line('problem', p.text, p.t)),
      el('details', {}, el('summary', { textContent: `${info.skipped.length} things weren\u2019t tested` }), ...stretches.map((s) => line('skipped', s.text, s.from)), ...(moments ? info.skipped.filter((s) => s.to === s.from).slice(0, 12).map((s) => line('skipped', s.text, s.from)) : [])),
      el('details', {}, el('summary', { textContent: 'What a quick look can\u2019t show' }), ...info.notes.map((t) => line('note', t))));
    this.track.replaceChildren(...look.marks().map((m) => { const e = el('i', { className: m.what.replaceAll(' ', '-'), title: m.text }); e.style.left = `${m.from * 100}%`; e.style.width = `max(2px, ${(m.to - m.from) * 100}%)`; return e; }));
  }
}
