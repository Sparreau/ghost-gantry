// Object outlines, as slicers write them for Klipper: where each object stands on the bed.

export interface Outline {
  name: string;
  center?: [number, number];
  /** Corners on the bed, mm. */
  polygon?: [number, number][];
}

/** Reads EXCLUDE_OBJECT_DEFINE lines from the start of a G-code file. Only looks at the first few
 * megabytes: they come before the first move of the first object. */
export async function readOutlines(file: Blob): Promise<Outline[]> {
  const out: Outline[] = [];
  const step = 1 << 20;
  let rest = '';
  for (let at = 0; at < Math.min(file.size, 16 * step); at += step) {
    const text = rest + new TextDecoder().decode(await file.slice(at, at + step).arrayBuffer());
    const cut = at + step < file.size ? text.lastIndexOf('\n') + 1 : text.length;
    rest = text.slice(cut);
    for (const m of text.slice(0, cut).matchAll(/^EXCLUDE_OBJECT_(DEFINE|START)\b([^\r\n]*)/gm)) {
      if (m[1] === 'START') return out;
      const one = readOutline(m[2]);
      if (one) out.push(one);
    }
  }
  return out;
}

function readOutline(line: string): Outline | null {
  const name = /\bNAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(line);
  if (!name) return null;
  const out: Outline = { name: name[1] ?? name[2] ?? name[3] };
  const center = /\bCENTER=\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/i.exec(line);
  if (center) out.center = [+center[1], +center[2]];
  const polygon = /\bPOLYGON=(\[.*\])/i.exec(line);
  if (polygon) {
    try {
      const p = JSON.parse(polygon[1]) as unknown;
      if (isPolygon(p)) out.polygon = p;
    } catch {
      // Not a list: the center alone still helps.
    }
  }
  return out;
}

const isPolygon = (p: unknown): p is [number, number][] =>
  Array.isArray(p) && p.length >= 3 && p.every((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1]));

/** Klipper's own list (`exclude_object.objects`), or one read from a file, checked. */
export function checkOutlines(list: unknown): Outline[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((o: any) => {
    if (!o || typeof o.name !== 'string') return [];
    const out: Outline = { name: o.name };
    if (Array.isArray(o.center) && o.center.length === 2 && o.center.every(Number.isFinite)) out.center = o.center;
    if (isPolygon(o.polygon)) out.polygon = o.polygon;
    return [out];
  });
}
