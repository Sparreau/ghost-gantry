// What the parts catalog says about a printer: the parts it really has, and trial builds that swap
// some of them. tools/catalog writes these files; nothing here is worked out by the page.

export type Known = 'measured' | 'published' | 'derived' | 'guess';
export type Level = 'stop' | 'warn' | 'check' | 'info';

export interface Finding { level: Level; code: string; title: string; why: string; known: Known; check?: string; fix?: string; link?: string }
export interface ConfigRow { section: string; option: string | null; action: string; from: string | null; to: string | null; why: string; known: Known | null; check?: string }
export interface Zone { x: [number, number]; y: [number, number] }
export interface Result {
  build: { id: string; name: string; trial: boolean; travel: { x: [number, number]; y: [number, number] } };
  verdict: { buildable: boolean; text: string; known: Known };
  parts: { id: string; part: string; name: string }[];
  findings: Finding[];
  config: ConfigRow[];
  clearance: { pairs: { name: string; touches: boolean; zones?: Zone[] }[]; lines: string[] } | null;
  check_by_hand: string[];
  changes: { lines: string[] } | null;
}

/** The catalog/<structure> that draws a build, and what that picture still gets wrong. */
const MODELS: Record<string, { structure: string; but?: string }> = {
  'a4t-g2': { structure: 'voron24-350-a4t' },
  'a4t-stock-idlers': { structure: 'voron24-350-a4t', but: 'The picture has the Beefy front idlers. This build keeps the stock ones.' },
  'a4t-crossbow': { structure: 'voron24-350-a4t', but: 'The filament cutter and its holder have no 3D model yet, so the picture leaves them out.' },
};

export class Builds {
  private constructor(readonly real: Result, readonly trials: Result[]) {}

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

  /** Its 3D model, or null if there is none. */
  model(id: string, real: string): { structure: string; but?: string } | null { return id === this.real.build.id ? { structure: real } : MODELS[id] ?? null; }
}

/** 0 fine, 1 needs a look, 2 likely trouble, 3 doesn't go together. */
export function worst(r: Result) { return r.findings.some((f) => f.level === 'stop') || !r.verdict.buildable ? 3 : r.findings.some((f) => f.level === 'warn') ? 2 : r.findings.some((f) => f.level === 'check') ? 1 : 0; }
/** A build's name without its printer's. */
/** What to call a printer's own parts, and whatever isn't them. */
export const own = (design: boolean) => (design
  ? { title: 'As designed', what: 'Nobody has built this one yet', back: 'Put the designed parts back', its: 'its designed parts', not: 'Not as designed' }
  : { title: 'As it really is', what: "The real printer's parts", back: 'Put the real parts back', its: 'its real parts', not: 'Not the real printer' });
export const nameOf = (r: Result, design = false) => (r.build.trial ? r.build.name.replace(/^SIM [\w-]+, /, '') : own(design).title);
