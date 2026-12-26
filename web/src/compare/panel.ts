// The panel for comparing a print with its model. Append `element` anywhere in the page's own style.
import './panel.css';
import { el } from '../ui/dom';
import type { Compare, CompareView, Nudge } from './index.ts';

const HOW = {
  gcode: 'Placed where the G-code file says.',
  beads: 'Placed by finding its shape in the print.',
  hand: 'Moved by hand.',
};

export class ComparePanel {
  readonly element: HTMLElement;
  /** Called by the panel's close button, after the comparison is switched off. */
  onclose: () => void = () => {};

  private readonly compare: Compare;
  private readonly pick = el('input', { type: 'file', accept: '.stl,.3mf', hidden: true });
  private readonly file = el('span');
  private readonly views: Record<'shell' | 'distance', HTMLButtonElement>;
  private readonly legend = el('div', { className: 'legend' });
  private readonly result = el('p', { className: 'result', role: 'status' });
  private readonly notes = el('ul', { className: 'notes' });
  private readonly models = el('select', { id: 'compare-model' });
  private readonly spots = el('select', { id: 'compare-spot' });
  private readonly choices: HTMLElement[];
  private readonly inputs = {} as Record<keyof Nudge, HTMLInputElement>;
  private readonly move: HTMLDetailsElement;
  private readonly where = el('p', { className: 'where' });
  private readonly show: HTMLElement;
  private readonly stop: () => void;

  constructor(compare: Compare) {
    this.compare = compare;
    const button = (text: string, title: string, onclick: () => void, className = '') =>
      el('button', { type: 'button', textContent: text, title, onclick, className });

    this.pick.onchange = () => {
      const f = this.pick.files?.[0];
      if (f) void compare.open(f);
      this.pick.value = '';
    };
    const view = (v: CompareView & ('shell' | 'distance'), text: string, title: string) => button(text, title, () => { compare.view = v; });
    this.views = {
      shell: view('shell', 'Model over print', 'The model as a see-through shell. Plastic that sticks out shows in front of it'),
      distance: view('distance', 'Distance', 'Colors the plastic by how far its surface is from the model'),
    };
    this.show = el('div', { className: 'show', role: 'group', 'aria-label': 'View' }, this.views.shell, this.views.distance);

    const l = compare.legend;
    const ticks = el('div', { className: 'ticks' }, ...l.ticks.map(({ at, mm }) => {
      const s = el('span', { textContent: mm > 0 ? `+${mm}` : `\u2212${Math.abs(mm)}` });
      s.style.left = `${at * 100}%`;
      return s;
    }));
    const bar = el('div', { className: 'bar' }), rest = el('i');
    bar.style.background = l.css;
    rest.style.background = l.none;
    this.legend.append(
      el('div', { className: 'ends' }, el('span', { textContent: 'Too little plastic' }), el('span', { textContent: 'Too much, mm' })),
      bar, ticks, el('div', { className: 'rest' }, rest, el('span', { textContent: 'Not compared: inside, support, other objects' })));

    this.models.onchange = () => compare.choose({ model: Number(this.models.value) });
    this.spots.onchange = () => compare.choose({ spot: Number(this.spots.value) });
    this.choices = [
      el('label', { htmlFor: 'compare-model', textContent: 'Model' }), this.models,
      el('label', { htmlFor: 'compare-spot', textContent: 'Print' }), this.spots,
    ];

    const field = (key: keyof Nudge, text: string, step: string, factor = 1) => {
      const input = (this.inputs[key] = el('input', { type: 'number', step }));
      input.oninput = () => {
        const v = Number(input.value) / factor;
        if (input.value !== '' && Number.isFinite(v) && (key !== 'scale' || (v > 0.01 && v < 100))) compare.nudge({ [key]: v });
      };
      return el('label', {}, text, input);
    };
    this.move = el('details', {},
      el('summary', { textContent: 'Move the model' }),
      el('div', { className: 'move' },
        field('x', 'Right, mm', '0.05'), field('turn', 'Turn, \u00b0', '0.5'),
        field('y', 'Back, mm', '0.05'), field('scale', 'Size, %', '0.1', 100),
        field('z', 'Up, mm', '0.05'),
        el('div', { className: 'actions' },
          button('Tip forward', 'Tips the model over a quarter turn, toward the front', () => compare.tip('x')),
          button('Tip sideways', 'Tips the model over a quarter turn, to the right', () => compare.tip('y')),
          button('Start over', 'Puts the model back where it fits best', () => compare.align({ model: this.pickedModel, spot: this.pickedSpot }), 'plain'))),
      this.where) as HTMLDetailsElement;

    this.element = el('aside', { className: 'compare', 'aria-label': 'Compare with the model' },
      el('header', {}, el('h2', { textContent: 'Compare with the model' }), button('Close', 'Back to the plain print', () => { compare.view = 'off'; this.onclose(); }, 'plain')),
      el('div', { className: 'file' }, this.file, button('Open...', 'Choose the STL or 3MF this was printed from', () => this.pick.click()), this.pick),
      this.show, this.legend, this.result, this.notes, el('div', { className: 'pick' }, ...this.choices), this.move);
    this.stop = compare.listen(() => this.update());
    this.update();
  }

  private get pickedModel(): number | undefined {
    return this.compare.state.models.length > 1 ? this.compare.state.model : undefined;
  }
  private get pickedSpot(): number | undefined {
    return this.compare.state.placed?.spot;
  }

  private update(): void {
    const { state: s, view } = this.compare;
    this.file.textContent = s.file ?? s.line;
    this.file.title = s.file ?? '';
    this.file.className = s.file ? '' : 'none';
    const on = s.placed !== null;
    this.show.hidden = this.move.hidden = !on;
    this.legend.hidden = !on || view !== 'distance';
    for (const v of ['shell', 'distance'] as const) this.views[v].setAttribute('aria-pressed', String(view === v));
    this.result.hidden = s.status === 'empty';
    this.result.textContent = s.line;
    this.result.className = `result${s.status === 'failed' ? ' bad' : s.status === 'ready' ? '' : ' busy'}`;
    this.notes.hidden = !s.notes.length;
    this.notes.replaceChildren(...s.notes.map((n) => el('li', { textContent: n })));

    const fill = (select: HTMLSelectElement, names: string[], chosen: number, from: number) => {
      const many = on && names.length > 1;
      this.choices[from].hidden = this.choices[from + 1].hidden = !many;
      if (!many) return;
      if (names.some((n, i) => select.options[i]?.textContent !== n) || select.options.length !== names.length) {
        select.replaceChildren(...names.map((n, i) => el('option', { value: String(i), textContent: n })));
      }
      select.value = String(chosen);
    };
    fill(this.models, s.models, s.model, 0);
    fill(this.spots, s.placed?.spots.map((p) => p.name) ?? [], s.placed?.spot ?? 0, 2);
    (this.choices[0].parentElement ?? this.models.parentElement!).hidden = this.choices.every((c) => c.hidden);
    if (s.placed) {
      this.where.textContent = HOW[s.placed.how];
      for (const [key, factor] of [['x', 1], ['y', 1], ['z', 1], ['turn', 1], ['scale', 100]] as const) {
        const input = this.inputs[key];
        // Leave the one being typed in alone.
        if (document.activeElement !== input) input.value = String(Math.round(s.placed.nudge[key] * factor * 1000) / 1000);
      }
    }
  }

  dispose(): void {
    this.stop();
    this.element.remove();
  }
}
