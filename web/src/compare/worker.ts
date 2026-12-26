// Runs the comparison off the page's thread. One message in, one answer out, in order.
import { Engine, inOneLine, type Nudge, type Placed, type Report } from './engine.ts';
import { readModel } from './model-file.ts';
import type { Outline } from './outlines.ts';
import { shellShape, type ShellShape } from './shell-shape.ts';

export type Ask =
  /** Reads a file. Nothing leaves this PC: the worker has no network code. */
  | { do: 'open'; file: Blob; name: string }
  | { do: 'plate'; outlines: Outline[] }
  | { do: 'beads'; records: ArrayBuffer }
  /** Lines the model up. Without `model` or `spot` it finds the best one itself. `again`: as before,
   * now that there's more of the print. */
  | { do: 'align'; model?: number; spot?: number; again?: boolean }
  | { do: 'move'; nudge: Nudge }
  | { do: 'tip'; axis: 'x' | 'y' | 'z' }
  | { do: 'measure'; layers: Uint32Array; tolerance: number };

export interface Answers {
  open: { models: string[]; notes: string[] };
  plate: null;
  beads: null;
  align: { placed: Placed; model: number; shape: ShellShape | null; notes: string[] };
  move: Placed;
  tip: Placed;
  measure: { from: number; marks: Int16Array; report: Report; line: string; placed: Placed; stale: boolean };
}

const engine = new Engine();
/** The model whose shell the page has. */
let shown: unknown = null;

async function answer(m: Ask): Promise<{ value: Answers[Ask['do']]; move?: Transferable[] }> {
  switch (m.do) {
    case 'open': {
      const file = await readModel(m.file, m.name);
      engine.open(file.solids);
      shown = null;
      return { value: { models: engine.models.map((s) => s.name), notes: file.notes } };
    }
    case 'plate':
      engine.clear();
      engine.outlines = m.outlines;
      return { value: null };
    case 'beads':
      engine.walls.add(new Float32Array(m.records));
      return { value: null };
    case 'align': {
      const placed = m.again ? engine.alignAgain() : engine.align(m.spot, m.model);
      let shape: ShellShape | null = null;
      if (shown !== engine.surface) {
        shape = shellShape(engine.surface!);
        shown = engine.surface;
      }
      return {
        value: { placed, model: engine.model, shape, notes: engine.fitted },
        move: shape ? [shape.position.buffer, shape.normal.buffer, shape.edges.buffer] : [],
      };
    }
    case 'move':
      return { value: engine.move(m.nudge) };
    case 'tip':
      return { value: engine.tip(m.axis) };
    case 'measure': {
      engine.layers = Array.from(m.layers);
      engine.tolerance = m.tolerance;
      const { from, marks } = engine.measure();
      const report = engine.report();
      return {
        value: { from, marks, report, line: inOneLine(report), placed: engine.placed!, stale: engine.stale },
        move: [marks.buffer],
      };
    }
  }
}

let last: Promise<unknown> = Promise.resolve();
addEventListener('message', (e: MessageEvent<{ id: number; ask: Ask }>) => {
  const { id, ask } = e.data;
  last = last.then(() => answer(ask)).then(
    ({ value, move }) => (postMessage as (m: unknown, t?: Transferable[]) => void)({ id, value }, move ?? []),
    (error: unknown) => postMessage({ id, error: error instanceof Error ? error.message : String(error) }),
  );
});
