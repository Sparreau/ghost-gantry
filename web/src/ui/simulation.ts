import type { Simulation } from '../live/protocol.ts';
import { clock, el, put } from './dom';

export type SimCommand = { rate: number } | { mode: string } | { resume: number };

/** Controls the shared machine. Replay has its own controls. */
export class SimulationPanel {
  readonly root = el('div', { className: 'sim-controls', hidden: true });
  private speed = el('select', { 'aria-label': 'Simulation speed' },
    ...[1, 2, 4, 8, 12, 16].map(rate => el('option', { value: String(rate), textContent: `${rate}×` })));
  private pace = el('span', { title: 'Measured speed over the last three seconds' });
  private policy = el('select', { 'aria-label': 'On collision' },
    ...['Warn', 'Pause', 'Fail'].map(textContent => el('option', { value: textContent.toLowerCase(), textContent })));
  private incident = el('div', { className: 'incident', hidden: true });
  private last = '';
  private requested?: number;
  private measuringUntil = 0;

  constructor(private send: (args: SimCommand) => void, private inspect?: (t: number) => void) {
    this.speed.onchange = () => { send({ rate: Number(this.speed.value) }); this.speed.blur(); };
    this.policy.onchange = () => { send({ mode: this.policy.value }); this.policy.blur(); };
    this.root.append(
      el('label', { title: 'Changes simulated time for every viewer of this printer' }, 'Simulation speed', this.speed, this.pace),
      el('label', { title: 'Toolhead dimensions are estimates. Pause freezes simulated time. Fail requests a Klipper emergency stop.' }, 'On collision', this.policy),
      this.incident,
    );
  }

  update(state?: Simulation, pace = 1) {
    this.root.hidden = !state;
    if (!state) { this.requested = undefined; return; }
    if (this.requested !== undefined && state.rate !== this.requested) {
      this.measuringUntil = performance.now() + 3000;
    }
    this.requested = state.rate;
    if (![...this.speed.options].some(o => Number(o.value) === state.rate)) {
      this.speed.add(new Option(`${state.rate}×`, String(state.rate)));
    }
    if (document.activeElement !== this.speed) this.speed.value = String(state.rate);
    if (document.activeElement !== this.policy) this.policy.value = state.mode;
    this.speed.disabled = this.policy.disabled = state.paused;
    put(this.pace, state.paused ? 'Paused' : performance.now() < this.measuringUntil ? '…' : `${pace.toFixed(1)}×`);
    const hit = state.incident;
    if (!hit) { this.last = ''; this.incident.hidden = true; return; }
    const key = `${hit.id}/${hit.t}/${state.paused}`;
    if (key === this.last) return;
    this.last = key;
    this.incident.hidden = false;
    const what = state.paused ? 'Paused on collision' : hit.action === 'fail' ? 'Simulation failed' : 'Collision detected';
    this.incident.replaceChildren(el('strong', { role: 'alert', textContent: what }),
      el('p', { textContent: `${clock(hit.t)} · ${hit.text}` }));
    if (this.inspect) this.incident.append(el('button', { type: 'button', textContent: 'Inspect', onclick: () => this.inspect!(hit.t) }));
    if (state.paused) this.incident.append(el('button', { type: 'button', textContent: 'Resume simulation', onclick: () => this.send({ resume: hit.id }) }));
    else this.incident.append(el('button', { type: 'button', textContent: 'Dismiss', onclick: () => { this.incident.hidden = true; } }));
    this.incident.scrollIntoView({ block: 'nearest' });
  }
}
