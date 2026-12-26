// The panel for quick looks: what there is, making a new one, and what there is to know about the one that's shown.
import type { Job } from '../quicklook/starter.ts';
import type { QuickIndex } from '../quicklook/format.ts';
import type { Mark, QuickInfo } from '../quicklook/quick-look.ts';
import { clock, el, put } from './dom';

export interface QuickHooks { open(name: string): void; make(file: File): void; cancel(): void; leave(): void; seek(t: number): void; close(): void }
export interface QuickState {
  /** Every one made for this printer. Null until that's known. */
  all: QuickIndex | null;
  /** The one that's shown. */
  shown: QuickInfo | null;
  /** The one being made, as far as the page's server knows, and how much of its file was sent. */
  job: Pick<Job, 'file' | 'stage' | 'name' | 'text'> | null; sent: number;
  /** Why the last one couldn't be made or shown. */
  failed: string | null;
}

const long = (s: number) => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${m} min` : s < 60 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`; };

export class QuickPanel {
  readonly root = el('aside', { className: 'parts controls quick', hidden: true, 'aria-label': 'Quick look' });
  private pick = el('input', { type: 'file', accept: '.gcode,.g,.gco', hidden: true });
  private busy = el('section', { className: 'busy', hidden: true });
  private doing = el('p');
  private bar = el('progress', { max: 1 });
  private failed = el('p', { className: 'say no', hidden: true });
  private about = el('section', { hidden: true });
  private list = el('div', { className: 'builds looks' });
  private none = el('p', { className: 'dim' });
  private choose = el('button', { type: 'button', className: 'primary', textContent: 'Choose a file' });
  private keys = new Map<HTMLElement, string>();

  constructor(private hooks: QuickHooks) {
    this.pick.onchange = () => { const f = this.pick.files?.[0]; this.pick.value = ''; if (f) hooks.make(f); };
    this.choose.onclick = () => this.pick.click();
    this.busy.append(this.doing, this.bar, el('div', { className: 'actions' }, el('button', { type: 'button', textContent: 'Cancel', onclick: () => hooks.cancel() })));
    this.root.append(
      el('header', {}, el('h2', { textContent: 'Quick look' }), el('button', { type: 'button', className: 'plain', textContent: 'Close', onclick: () => hooks.close() })),
      el('div', { className: 'about' }, this.about, this.busy,
        el('section', {}, el('p', { className: 'dim', textContent: 'Works out a whole print ahead of time, so you can play it back from start to end. A 14-hour print takes about 3 minutes.' }), el('div', { className: 'actions' }, this.choose, this.pick), this.failed),
        el('section', {}, el('h3', { textContent: 'Ready to open' }), this.none, this.list)));
  }

  get open() { return !this.root.hidden; }
  set open(on: boolean) { this.root.hidden = !on; }

  /** Fills `n` again only when what it says has changed. */
  private fill(n: HTMLElement, key: unknown, what: () => (Node | string)[]) { const k = JSON.stringify(key); if (this.keys.get(n) === k) return; this.keys.set(n, k); n.replaceChildren(...what()); }

  update(s: QuickState) {
    if (this.root.hidden) return;
    const i = s.shown, making = i?.making ?? null, sending = s.job && !/done|failed|canceled/.test(s.job.stage) ? s.job : null;
    this.busy.hidden = !making && !sending; this.choose.disabled = !this.busy.hidden;
    if (!this.busy.hidden) {
      const file = s.job && (!i?.making || s.job.name === i.name) ? s.job.file : i!.file, share = making ? making.share : sending!.stage === 'receiving' ? s.sent : 0;
      put(this.doing, making?.share ? `Working out ${file}, ${Math.round(share * 100)}%${making.quiet > 30 ? `. Nothing new for ${Math.round(making.quiet)} s` : ''}`
        : sending?.stage === 'receiving' ? `Sending ${file}, ${Math.round(share * 100)}%` : sending?.text ?? `Getting ${file} ready`);
      if (share) this.bar.value = share; else this.bar.removeAttribute('value');
    }
    this.failed.hidden = !s.failed; put(this.failed, s.failed ?? '');

    this.about.hidden = !i;
    if (i) this.fill(this.about, [i.name, i.file, i.seconds, i.layers.length, i.loaded < 1 && !making, i.skipped, i.problems, i.stopped, i.notes, i.older], () => {
      const at = (t: number) => el('button', { type: 'button', className: 'at', textContent: clock(t), title: 'Show this moment', onclick: () => this.hooks.seek(t) });
      const end = i.stopped, more = i.problems.filter((p) => !end || p.t !== end.t || p.text !== end.text);
      const fold = (title: string, ...what: Node[]) => what.length ? el('details', {}, el('summary', { textContent: title }), el('ul', {}, ...what)) : '';
      return [
        el('h3', { textContent: i.file }), el('p', { className: 'dim', textContent: `${i.seconds ? clock(i.seconds) : 'Not known yet'}, ${i.layers.length.toLocaleString('en-US')} ${i.layers.length === 1 ? 'layer' : 'layers'}` }),
        ...(end ? [el('article', { className: 'stop' }, el('p', {}, at(end.t), end.text))] : []),
        ...i.older.map((t) => el('article', { className: 'warn' }, el('p', { textContent: t }))),
        ...more.slice(0, 20).map((p) => el('article', { className: 'warn' }, el('p', {}, at(p.t), p.text))), ...(more.length > 20 ? [el('p', { className: 'dim', textContent: `And ${more.length - 20} more.` })] : []),
        fold('What it skips', ...i.skipped.slice(0, 40).map((q) => el('li', {}, at(q.from), q.text))),
        fold('What it can’t show', ...[...i.notes, 'The fans and the display stay off, and the toolhead’s lights stay on.'].map((t) => el('li', { textContent: t }))),
      ];
    });

    const all = s.all?.results ?? [], names = all.map((r) => r.made.gcode.name);
    this.none.hidden = all.length > 0; put(this.none, s.all ? 'None yet.' : 'Looking');
    this.fill(this.list, [all.map((r) => [r.name, r.t]), i?.name], () => all.map((r, k) => {
      const twin = names.indexOf(names[k]) !== names.lastIndexOf(names[k]);
      return el('button', { type: 'button', 'aria-selected': String(r.name === i?.name), onclick: () => this.hooks.open(r.name) }, el('strong', { textContent: twin ? r.name : names[k].replace(/\.(gcode|gco|g)$/i, '') }), el('em', { textContent: long(r.t) }));
    }));
  }
}

/** Skipped stretches and problems, in a thin strip under the time slider. */
export class Marks {
  readonly root = el('div', { className: 'marks', hidden: true });
  private key = '';
  constructor(private seek: (share: number) => void) {}
  show(marks: Mark[]) {
    const key = JSON.stringify(marks); if (key === this.key) return; this.key = key;
    this.root.hidden = !marks.length;
    this.root.replaceChildren(...marks.map((m) => {
      const e = el('i', { className: /^(problem|stopped)$/.test(m.what) ? m.what : 'skipped', title: m.text, onclick: () => this.seek(m.from) });
      e.style.left = `${m.from * 100}%`; e.style.width = `max(3px, ${(m.to - m.from) * 100}%)`; return e;
    }));
  }
}
