// Sends files from a few folders to the page, whole or in parts. Used by vite.config.ts, by the
// demo in web/mock.
import { closeSync, createReadStream, fstatSync, openSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.hdr': 'image/vnd.radiance', '.exr': 'image/x-exr', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.md': 'text/markdown',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/** The part of a file that a `Range` header asks for, both ends included. Null: send all of it, as there's
 * no range in a unit we know. False: it can't be met. One part at a time, which is all a page needs. */
export function partOf(range: string | undefined, size: number): { from: number; to: number } | null | false {
  const asked = /^\s*bytes\s*=(.*)$/i.exec(range ?? '')?.[1];
  if (asked === undefined) return null;
  const m = /^\s*(\d{0,15})\s*-\s*(\d{0,15})\s*$/.exec(asked);
  if (!m || (!m[1] && !m[2])) return false;
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return from <= to && from < size && !(m[2] && m[1] && Number(m[2]) < from) ? { from, to } : false;
}

/** Whether `file`, after following links, is still inside one of the folders, which may be links themselves. */
function inside(file: string, folders: string[]): boolean {
  const real = realpathSync.native(file);
  return folders.some((f) => { try { return real.startsWith(realpathSync.native(f) + sep); } catch { return false; } });
}

/** Answers for the files under `root`, and only for those in `folders`. Anything else is "not found". A
 * folder inside one of `listed` gives the names of what's in it. */
export function localFiles(root: string, folders: string[], listed: string[] = []): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const no = (code: number) => { res.statusCode = code; res.end(); };
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); return no(405); }
    let fd = -1;
    try {
      const path = decodeURIComponent((req.url ?? '/').split('?')[0]), file = resolve(root, '.' + path);
      // A colon names a drive, or a hidden stream of a file.
      if (/[\0:]/.test(path) || !folders.some((f) => file.startsWith(f + sep)) || !inside(file, folders)) return no(404);
      if (listed.length && inside(file, listed) && statSync(file).isDirectory()) {
        res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-cache');
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(readdirSync(file))); return;
      }
      // Open it before looking at it: a file that's being made can be replaced or removed at any moment.
      fd = openSync(file, 'r');
      const info = fstatSync(fd); if (!info.isFile()) return no(404);
      const tag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
      res.setHeader('ETag', tag); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Accept-Ranges', 'bytes');
      if (req.headers['if-none-match'] === tag) return no(304);
      // With `If-Range`, a part is only wanted if the file is still the one the other parts came from.
      const since = req.headers['if-range'], part = since && since !== tag ? null : partOf(req.headers.range, info.size);
      if (part === false) { res.setHeader('Content-Range', `bytes */${info.size}`); return no(416); }
      const { from, to } = part ?? { from: 0, to: info.size - 1 };
      if (part) { res.statusCode = 206; res.setHeader('Content-Range', `bytes ${from}-${to}/${info.size}`); }
      res.setHeader('Content-Type', TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
      res.setHeader('Content-Length', to - from + 1);
      if (req.method === 'HEAD' || to < from) { res.end(); return; }
      const read = createReadStream('', { fd, start: from, end: to, highWaterMark: 1 << 18 });
      fd = -1;   // the stream closes it
      read.on('error', () => res.destroy()); res.on('close', () => read.destroy());
      read.pipe(res);
    } catch { if (!res.headersSent) no(404); else res.destroy(); }
    finally { if (fd >= 0) closeSync(fd); }
  };
}
