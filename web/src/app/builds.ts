// What the parts catalog says about a printer: the parts it really has, and trial builds that swap
// some of them. tools/catalog writes these files; nothing here is worked out by the page.

export type Known = 'measured' | 'published' | 'derived' | 'guess';
export type Level = 'stop' | 'warn' | 'check' | 'info';

export interface Finding { level: Level; code: string; title: string; why: string; known: Known; check?: string; fix?: string; link?: string }
export interface ConfigRow { section: string; option: string | null; action: string; from: string | null; to: string | null; why: string; known: Known | null; check?: string }
export interface Zone { x: [number, number]; y: [number, number] }
export interface Result {
  build: { id: string; name: string; trial: boolean; swap?: Swap[]; travel: { x: [number, number]; y: [number, number] } };
  verdict: { buildable: boolean; text: string; known: Known };
  parts: { id: string; part: string; name: string }[];
  findings: Finding[];
  config: ConfigRow[];
  clearance: { pairs: { name: string; touches: boolean; zones?: Zone[] }[]; lines: string[] } | null;
  check_by_hand: string[];
  changes: { lines: string[] } | null;
}

/** What a build changes, by kind of part. `also`: it has this one too, but another build is the choice for it. */
export interface Swap { kind: string; name: string; also?: boolean; model?: string; but?: string }
/** One line of a kind: the printer's own part, or a build that swaps it. */
export interface Option { id: string; name: string }

export class Builds {
  readonly real: Result;
  readonly trials: Result[];
  private constructor(real: Result, trials: Result[]) { this.real = real; this.trials = trials; }

  /** Null if nobody has checked this printer's parts yet. */
  static async load(printer: string): Promise<Builds | null> {
    const at = `/local/catalog/${encodeURIComponent(printer)}/`;
    const list = await fetch(at).then((r) => (r.ok ? r.json() as Promise<string[]> : []));
    const all = await Promise.all(list.filter((f) => f.endsWith('.json')).map((f) => fetch(at + encodeURIComponent(f)).then((r) => r.json() as Promise<Result>)));
    const real = all.find((r) => !r.build.trial);
    return real ? new Builds(real, all.filter((r) => r.build.trial).sort((a, b) => worst(a) - worst(b) || a.build.name.localeCompare(b.build.name))) : null;
  }

  get all() { return [this.real, ...this.trials]; }
  get(id: string) { return this.all.find((r) => r.build.id === id) ?? null; }

  /** The build the simulator runs, from its list of slots that aren't the real printer's. Null if it's none of these. */
  match(changed: Record<string, string | null>): string | null {
    const text = (o: Record<string, string | null>) => JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
    const want = text(changed), was = new Map(this.real.parts.map((p) => [p.id, p.part]));
    for (const r of this.all) {
      const now = new Map(r.parts.map((p) => [p.id, p.part])), diff: Record<string, string | null> = {};
      for (const id of new Set([...was.keys(), ...now.keys()])) if (was.get(id) !== now.get(id)) diff[id] = now.get(id) ?? null;
      if (text(diff) === want) return r.build.id;
    }
    return null;
  }

  /** Its 3D model, and what that still gets wrong. Null if there is none. */
  model(id: string, real: string): { structure: string; but?: string } | null {
    if (id === this.real.build.id) return { structure: real };
    const s = this.get(id)?.build.swap?.find((x) => x.model);
    return s ? { structure: s.model!, but: s.but } : null;
  }

  /** Every kind of part that can be swapped, with its choices. The printer's own comes first. */
  get kinds(): { kind: string; options: Option[] }[] {
    const own = new Map((this.real.build.swap ?? []).map((s) => [s.kind, s.name])), out = new Map([...own.keys()].map((k) => [k, [] as Option[]]));
    for (const r of this.trials) for (const s of r.build.swap ?? []) if (!s.also) out.set(s.kind, [...(out.get(s.kind) ?? []), { id: r.build.id, name: s.name }]);
    const loose = this.trials.filter((r) => !r.build.swap?.some((s) => !s.also)).map((r) => ({ id: r.build.id, name: nameOf(r) }));
    if (loose.length) out.set('other builds', loose);
    return [...out].filter(([, options]) => options.length).map(([kind, options]) => ({ kind, options: [{ id: this.real.build.id, name: own.get(kind) ?? 'None' }, ...options.sort((a, b) => a.name.localeCompare(b.name))] }));
  }
}

/** 0 fine, 1 needs a look, 2 likely trouble, 3 doesn't go together. */
export function worst(r: Result) { return r.findings.some((f) => f.level === 'stop') || !r.verdict.buildable ? 3 : r.findings.some((f) => f.level === 'warn') ? 2 : r.findings.some((f) => f.level === 'check') ? 1 : 0; }
/** A build's name without its printer's. */
/** What to call a printer's own parts, and whatever isn't them. */
export const own = (design: boolean) => (design
  ? { title: 'As designed', what: 'Nobody has built this one yet', back: 'Put the designed parts back', its: 'its designed parts', not: 'Not as designed' }
  : { title: 'As it really is', what: "The real printer's parts", back: 'Put the real parts back', its: 'its real parts', not: 'Not the real printer' });
export const nameOf = (r: Result, design = false) => (r.build.trial ? r.build.name.replace(/^SIM [\w-]+, /, '') : own(design).title);
