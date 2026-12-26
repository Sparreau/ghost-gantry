// What you can do to the simulated printer by hand: filament, the plate, and breaking things.
import type { Job } from '../app/hands';
import type { Fault, Tool } from '../live/protocol';
import { el, put } from './dom';

export interface ControlsState {
  live: boolean; printing: boolean;
  /** The filament that's in, if any. */
  loaded: Tool | null;
  /** What it can load. */
  materials: string[];
  faults: Fault[];
  /** Is there anything on the plate? */
  print: boolean;
  /** What's being done, which part of the panel it's about, and whether it can be given up. */
  busy: string | null; job: Job; waiting: boolean;
  refused: { what: Job | 'fault'; why: string } | null;
  /** Where a job got cut short. */
  halfway: string | null;
}
export interface ControlsHooks { load(material: string, color: string): void; unload(): void; clearPlate(): void; giveUp(): void; fault(name: string, on: boolean): void; close(): void }

export class ControlsPanel {
  readonly root = el('aside', { className: 'parts controls', hidden: true, 'aria-label': 'Controls' });
  private swatch = el('i', { className: 'swatch' });
  private holds = el('span');
  private material = el('select', { 'aria-label': 'Material to load' });
  private color = el('input', { type: 'color', value: '#1f6fb2', 'aria-label': 'Color to load' });
  private loadButton = el('button', { type: 'button', className: 'primary' });
  private unloadButton = el('button', { type: 'button', textContent: 'Unload' });
  private clearButton = el('button', { type: 'button', textContent: 'Take the print off' });
  private giveUp = el('button', { type: 'button', textContent: 'Stop waiting' });
  private faults = el('ul', { className: 'faults' });
  private says = { filament: el('p', { className: 'say' }), plate: el('p', { className: 'say' }), fault: el('p', { className: 'say' }) };

  constructor(hooks: ControlsHooks) {
    this.loadButton.onclick = () => hooks.load(this.material.value, this.color.value);
    this.unloadButton.onclick = () => hooks.unload();
    this.clearButton.onclick = () => hooks.clearPlate(); this.giveUp.onclick = () => hooks.giveUp();
    this.faults.onchange = (e) => { const b = e.target as HTMLInputElement; hooks.fault(b.value, b.checked); };
    const part = (title: string, ...what: Node[]) => el('section', {}, el('h3', { textContent: title }), ...what);
    this.root.append(
      el('header', {}, el('h2', { textContent: 'Controls' }), el('button', { type: 'button', className: 'plain', textContent: 'Close', onclick: () => hooks.close() })),
      el('div', { className: 'about' },
        part('Filament', el('p', { className: 'holds' }, this.swatch, this.holds), el('div', { className: 'actions' }, this.material, this.color, this.loadButton, this.unloadButton), this.says.filament),
        part('Plate', el('div', { className: 'actions' }, this.clearButton, this.giveUp), this.says.plate),
        part('Break something', el('p', { className: 'dim', textContent: "The machine acts as if this had really happened. Klipper isn't told, so you can see what it notices." }), this.faults, this.says.fault)));
  }

  get open() { return !this.root.hidden; }
  set open(on: boolean) { this.root.hidden = !on; }

  update(s: ControlsState) {
    if (this.root.hidden) return;
    const materials = s.materials.join();
    if (this.material.dataset.key !== materials) {
      this.material.dataset.key = materials; const was = this.material.value || s.loaded?.material || 'ABS';
      this.material.replaceChildren(...s.materials.map((m) => el('option', { value: m, textContent: m, selected: m === was })));
    }
    this.swatch.hidden = !s.loaded; if (s.loaded) this.swatch.style.background = s.loaded.color;
    put(this.holds, s.loaded ? `${s.loaded.material} is in the extruder` : 'Nothing is in the extruder');
    put(this.loadButton, s.loaded ? 'Change' : 'Load'); this.unloadButton.hidden = !s.loaded;
    const free = s.live && !s.printing && !s.busy;
    for (const b of [this.loadButton, this.unloadButton]) b.disabled = !free;
    this.clearButton.disabled = !free || !s.print; this.giveUp.hidden = !s.waiting || s.job !== 'plate';
    const key = JSON.stringify([s.faults, s.live]);
    if (this.faults.dataset.key !== key) {
      this.faults.dataset.key = key;
      this.faults.replaceChildren(...s.faults.map((f) => el('li', {}, el('label', {}, el('input', { type: 'checkbox', value: f.name, checked: f.on, disabled: !s.live }), f.title))));
    }
    const say = (what: keyof typeof this.says, text: string) => { const no = s.refused?.what === what; put(this.says[what], no ? s.refused!.why : text); this.says[what].hidden = !this.says[what].textContent; this.says[what].classList.toggle('no', no); };
    const waits = !s.live ? "The simulator isn't running." : s.printing ? 'Not while it prints.' : '';
    const doing = s.busy && `${s.busy}.`;
    say('filament', doing && s.job !== 'plate' ? doing : waits);
    say('plate', doing && s.job === 'plate' ? doing : waits || (s.print ? '' : 'The plate is empty.'));
    say('fault', s.live && !s.faults.length ? 'This simulator is too old for this. Stop it and start it again to update it.' : '');
  }
}
