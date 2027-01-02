// What you'd do to a printer with your own hands: change the filament or the parts, take the print off,
// break something. Most take several steps: Klipper must heat the nozzle to let go of the filament, and
// nobody works on a hot printer. The simulator decides what's allowed; this only obeys.
//
// Each printer shown gets its own Hands, so no step can reach another one. A note kept outside the page
// says how far a job got, for when the page is closed or switched to another printer halfway.
import type { LiveClient } from '../live/client.ts';
import type { Reply } from '../live/protocol.ts';
import { filament, gcode, heaters, type Heaters, type SimPrinter } from './printers.ts';

export type Job = 'filament' | 'parts' | 'plate';
export interface Filament { material: string; color: string }
/** How far a job got, and how to leave the printer as it was. */
export interface Note {
  /** The simulator's own number for this run. A restart undoes everything. */
  session: string; job: Job;
  /** What it was doing, as in "it stopped while heating the nozzle". */
  step: string;
  /** Why it stopped. Null: the page was closed. */
  why: string | null;
  /** The filament it took out and hadn't put back, and of which tool. */
  out: (Filament & { tool: string }) | null;
  /** What the heaters were asked for before, and what the nozzle was last asked for. */
  before: Omit<Heaters, 'printing'>; nozzle: number;
  /** True once the heaters and the fan are as they were. */
  tidy: boolean;
}
/** Where notes are kept, and how one page keeps another off a printer. Tests bring their own. */
export interface Desk {
  read(id: string): Note | null; write(id: string, note: Note | null): void;
  /** Runs `go` with the printer to itself. Null if another page has it and it needn't wait. */
  hold<R>(id: string, wait: boolean, go: () => Promise<R>): Promise<R | null>;
}
const browser: Desk = {
  read: (id) => JSON.parse(localStorage.getItem(`halfway:${id}`) ?? 'null'),
  write: (id, note) => { if (note) localStorage.setItem(`halfway:${id}`, JSON.stringify(note)); else localStorage.removeItem(`halfway:${id}`); },
  hold: (id, wait, go) => navigator.locks.request(`hands:${id}`, wait ? {} : { ifAvailable: true }, (lock) => (lock ? go() : null)) as Promise<any>,
};

const STAGE: Record<Job, string> = { filament: 'Changing the filament', parts: 'Changing the parts', plate: 'Taking the print off' };
const seconds = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Hands {
  /** What is being done now, or null, and which job that's part of. */
  busy: string | null = null;
  job: Job = 'filament';
  /** True while it only waits for something to cool, which can be given up. */
  waiting = false;
  /** Why the last thing wasn't done, or where it stopped. */
  refused: { what: Job | 'fault'; why: string } | null = null;
  /** Where a job was cut short, which the page says without being asked. */
  halfway: string | null = null;
  private stop: string | null = null;
  private left = false;
  private note: Note | null = null;
  private start!: Note;

  readonly link: LiveClient;
  readonly printer: SimPrinter;
  private readonly desk: Desk;
  /** Between two tries, in seconds. */
  private readonly pause: number;

  constructor(link: LiveClient, printer: SimPrinter, desk: Desk = browser, pause = 1.5) { this.link = link; this.printer = printer; this.desk = desk; this.pause = pause; }

  /** For the printer's own status. */
  get stage() { return this.busy ? STAGE[this.job] : null; }
  /** The filament that's in, with its tool number. */
  get loaded() { return Object.entries(this.link.loaded).find(([, t]) => t.loaded) ?? null; }
  giveUp() { this.stop = 'You stopped waiting.'; }
  /** The page is about to show another printer. The job stops before its next step. */
  leave() { this.left = true; this.stop = 'The page was switched to another printer.'; }

  /** Call when the simulator says hello: finds what an earlier page left halfway, and leaves the heaters and
   * the fan as they were. */
  async welcome() {
    const session = this.link.hello!.session;
    await this.desk.hold(this.printer.id, true, async () => {   // waits for a page that's still at it
      const note = this.desk.read(this.printer.id);
      if (!note || this.busy) return;
      if (note.session !== session) { this.desk.write(this.printer.id, null); this.halfway = this.refused = null; return; }
      // The filament that's in comes with the first frame.
      for (let i = 0; i < 50 && !Object.keys(this.link.loaded).length; i++) await seconds(0.1);
      this.say(note);
      await this.tidy(note).catch(() => {});
    });
  }
  /** You've read where it stopped. */
  dismiss() { if (!this.halfway) return; this.halfway = this.refused = null; this.desk.write(this.printer.id, null); }

  unload() { return this.steps('filament', () => this.pullOut()); }

  /** Loads this, after unloading what's there. */
  load(material: string, color: string) {
    return this.steps('filament', async () => {
      const there = this.loaded;
      if (there) await this.pullOut();
      await this.putIn({ material, color }, there?.[0]);
    });
  }

  /** Fits other parts. If the simulator wants the filament out or everything cool first, does that, and
   * puts the filament back afterward. */
  fit(build: string, fitted: (answer: Reply) => void) {
    return this.steps('parts', async () => {
      const swap = async () => { fitted(await this.link.do('swap_part', { slot: 'build', part: build })); };
      this.busy = 'Fitting the parts';
      const no = await swap().then(() => null, why);
      if (no === null) return;
      if (!/filament|cool below|is moving|heater is on/.test(no)) throw new Error(no);
      const had = this.loaded;
      if (had) await this.pullOut();
      this.at('turning the heaters off');
      await this.run('TURN_OFF_HEATERS\nM106 S255', 0);
      await this.whenCool(swap);
      if (this.note) this.note.step = 'putting the filament back';
      if (had) await this.putIn(had[1], had[0]);
    });
  }

  /** Takes the print off, once the sheet has cooled. */
  clearPlate() {
    return this.steps('plate', async () => {
      this.at('turning the heaters off');
      await this.run('TURN_OFF_HEATERS', 0);
      await this.whenCool(async () => { await this.link.do('clear_bed'); });
    });
  }

  async fault(name: string, on: boolean) {
    if (this.refused?.what === 'fault') this.refused = null;
    try { await this.link.do('fault', { name, on }); } catch (e) { this.refused = { what: 'fault', why: why(e) }; }
  }

  /** One job at a time. Afterward the heaters get back what they were asked for before. */
  private async steps(job: Job, go: () => Promise<void>) {
    if (this.busy || this.left) return;
    this.busy = 'Starting'; this.job = job; this.refused = this.halfway = null; this.stop = null; this.note = null;
    const id = this.printer.id;
    try {
      const mine = await this.desk.hold(id, false, async () => {
        this.desk.write(id, null);
        try {
          const { printing, ...before } = await heaters(this.printer);
          this.start = { session: this.link.hello!.session, job, step: 'starting', why: null, out: null, before, nozzle: before.extruder, tidy: false };
          if (printing) throw new Error('A print is running. Let it finish or cancel it first.');
          await go();
          if (this.note) await this.tidy(this.note);
          this.desk.write(id, null);
        } catch (e) {
          const note = this.note as Note | null;
          if (!note) { this.refused = { what: job, why: why(e) }; return true; }   // nothing was done yet
          note.why = this.stop ?? why(e); this.desk.write(id, note);
          this.say(note);
          await this.tidy(note).catch(() => {});
        }
        return true;
      });
      if (!mine) this.refused = { what: job, why: 'Another window, or a step that was cut short, is still busy with this printer. Try again in a minute.' };
    } catch (e) { this.refused = { what: job, why: why(e) }; }
    finally { this.busy = null; this.waiting = false; }
  }

  /** Notes what comes next, or stops here if it was told to. */
  private at(step: string, detail = '') {
    if (this.stop) throw new Error(this.stop);
    this.note ??= this.start;
    this.note.step = step; this.desk.write(this.printer.id, this.note);
    this.busy = step[0].toUpperCase() + step.slice(1) + detail;
  }

  /** Says where a job stopped. The note stays until it's dismissed or another job starts. */
  private say(n: Note) {
    const out = n.out && !this.link.loaded[n.out.tool]?.loaded ? ` The ${n.out.material} is still out.` : '';
    const reason = n.why ?? 'The page was closed.';
    this.halfway = `${reason}${/[.!?]$/.test(reason) ? '' : '.'} ${STAGE[n.job]} stopped while ${n.step}.${out}`;
    this.refused = { what: n.job, why: this.halfway };
  }

  /** Runs G-code, unless a print has started meanwhile. `nozzle` is what it asks of the nozzle. */
  private async run(script: string, nozzle?: number) {
    if ((await heaters(this.printer)).printing) throw new Error('A print has started.');
    if (nozzle !== undefined && this.note) { this.note.nozzle = nozzle; this.desk.write(this.printer.id, this.note); }
    await gcode(this.printer, script);
  }

  /** Puts the fan and the heaters back, but leaves a print, or a heater someone else has set, alone. */
  private async tidy(note: Note) {
    if (note.tidy) return;
    const now = await heaters(this.printer), back: string[] = [];
    if (!now.printing && note.job === 'parts' && (now.fan === 1 || (now.fan === undefined && note.before.fan === undefined))) {
      back.push(`M106 S${Math.round((note.before.fan ?? 0) * 255)}`);
    }
    if (!now.printing && now.extruder === note.nozzle) {
      back.push(`M104 S${note.before.extruder}`);
    }
    if (!now.printing && note.job !== 'filament' && now.heater_bed === 0) back.push(`M140 S${note.before.heater_bed}`);
    if (back.length) await gcode(this.printer, back.join('\n'));
    note.tidy = true;
    if (this.desk.read(this.printer.id)) this.desk.write(this.printer.id, note);
  }

  /** Tries again until nothing is hot or moving any more. */
  private async whenCool(go: () => Promise<void>) {
    try {
      for (;;) {
        if (this.stop) throw new Error(this.stop);
        const no = await go().then(() => null, why);
        if (no === null) return;
        const hot = /^The (.+) is at (\d+) °C.*below (\d+)/.exec(no);
        // A heater's last pulse can still be under way.
        if (!hot && !/is moving|heater is on/.test(no)) throw new Error(no);
        if (hot) this.at(`waiting for the ${hot[1]} to cool`, `: ${hot[2]}°, and it must be under ${hot[3]}°`);
        else this.at(/heater/.test(no) ? 'waiting for the heater to turn off' : 'waiting for it to stand still');
        this.waiting = true;   // only now is there something to give up
        await seconds(this.pause);
      }
    } finally { this.waiting = false; }
  }

  private async pullOut() {
    const there = this.loaded;
    if (!there) throw new Error("There's no filament in the extruder.");
    const [tool, { material, color }] = there;
    await this.heat(material);
    this.at(`pulling the ${material} out`); this.note!.out = { material, color, tool }; this.desk.write(this.printer.id, this.note);
    const pull = await filament(this.printer, 'UNLOAD');
    for (let tries = 1; ; tries++) {
      // Without M400, Klipper answers before the move is done.
      await this.run(`${pull}\nM400`);
      await seconds(this.pause / 3);
      try { await this.link.do('unload_filament', { tool: Number(tool) }); break; } catch (e) { if (tries === 3 || !/grips|is moving/.test(why(e))) throw e; }
    }
  }

  private async putIn({ material, color }: Filament, tool = '0') {
    this.at(`loading the ${material}`);
    await this.link.do('load_filament', { tool: Number(tool), material, color });
    this.note!.out = null;
    await this.heat(material);
    this.at(`pushing the ${material} through`);
    await this.run(`${await filament(this.printer, 'LOAD')}\nM400`);
  }

  private async heat(material: string) {
    const c = this.link.hello?.materials?.[material] ?? 250;
    this.at(`heating the nozzle to ${c}°`);
    await this.run(`M109 S${c}`, c);
  }
}
