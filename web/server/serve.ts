// The workshop as an app (compose.yaml): the page, its big files, every simulated printer and quick look, all
// at one address. For work on the page, Vite does this with the same code (vite.config.ts).
//
//   /                          the page
//   /local/, /catalog/         big files, and the parts catalog
//   /state/<printer>           `simd`'s state for the page, a WebSocket
//   /sim/<printer>/            Mainsail and Moonraker, just as at a printer's own address. OrcaSlicer uses it too
//   /printers/<printer>/on     and /off and /restart (POST)
//   /quicklook/                quick look (quicklook.ts)
//   /printers.json             every printer there is (host/printer.py)
//   /orca/                     printer presets for OrcaSlicer
//   /workshop.json             what's running, and how full the disk is
//   /health                    for Docker
//
// There's no login, so two checks stand in for one. A request must be for an address of ours: that stops a
// site whose own name points here. And whatever reaches a printer must not come from another site's page.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { statfsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { localFiles } from './local-files.ts';
import { pass, passSocket, sayError, type Target } from './proxy.ts';

export interface Ports { state: Target; moonraker: Target; control: Target }
export interface ServeOptions {
  /** The addresses people use, such as http://127.0.0.1:28000. */
  origins: string[];
  /** The built page, one built Mainsail for each printer, the parts catalog, and the big files. */
  page: string; mainsail: string; catalog: string; local: string;
  printers: Record<string, Ports>;
  quicklook: Target;
}

/** Moonraker's own paths, as in Mainsail's nginx setup. */
const MOONRAKER = /^\/(websocket$|(printer|api|access|machine|server)\/)/;
const CSP = "connect-src 'self' blob: data:; frame-ancestors 'self'";

/** `page`: another site may link here, and that's all. `ours`: it comes from our own page, or from a program
 * that isn't a browser, such as OrcaSlicer. False: it isn't for us. */
export function whose(req: Pick<IncomingMessage, 'headers'>, origins: string[]): 'ours' | 'page' | false {
  const own = origins.find((o) => new URL(o).host === req.headers.host?.toLowerCase());
  if (!own) return false;
  const { origin } = req.headers, site = req.headers['sec-fetch-site'];
  return (origin === undefined || origin === own) && (site === undefined || site === 'same-origin' || site === 'none') ? 'ours' : 'page';
}

const escape = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** In place of Mainsail while there's no Moonraker for it to talk to. */
const offPage = (printer: string, on: boolean, why: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>SIM ${printer}</title><link rel="icon" type="image/png" href="/icon.png">
<style>body{font:16px system-ui;background:#16181c;color:#e8e8ea;display:grid;place-content:center;gap:16px;min-height:90vh;text-align:center}button{font:inherit;padding:10px 24px;border:0;border-radius:8px;background:#2f6fed;color:#fff}</style>
<h1>SIM ${printer} is ${on ? 'starting' : 'off'}</h1><p>${escape(why)}</p>${on ? '' : '<button>Start it</button>'}
<script>const b=document.querySelector('button');const wait=async()=>{for(;;){await new Promise(r=>setTimeout(r,1000));const s=await fetch('/workshop.json').then(r=>r.json()).catch(()=>null);if(s?.printers['${printer}']?.answers)location.reload()}};
if(b)b.onclick=async()=>{b.disabled=true;b.textContent='Starting';const r=await fetch('/printers/${printer}/on',{method:'POST'});if(r.ok)wait();else{b.disabled=false;b.textContent='Try again'}};else wait()</script></html>`;

export function serve(o: ServeOptions): Server {
  const folders = ['models', 'beads', 'catalog', 'quicklook'].map((f) => resolve(o.local, f));
  const files = {
    page: localFiles(resolve(o.page), [resolve(o.page)]), mainsail: localFiles(resolve(o.mainsail), Object.keys(o.printers).map((p) => resolve(o.mainsail, p))),
    local: localFiles(resolve(o.local), folders, [folders[2]]), catalog: localFiles(resolve(o.catalog), [resolve(o.catalog)]),
  };
  /** What a printer's own container says of it (docker/run.py). */
  const statusOf = async (p: Ports): Promise<any> => {
    try { return await (await fetch(`http://${p.control.host}:${p.control.port}/status`, { signal: AbortSignal.timeout(2500) })).json(); }
    catch { return { wanted: null, answers: false, text: 'Its container doesn\u2019t answer.' }; }
  };
  const status = async () => {
    const printers = await Promise.all(Object.entries(o.printers).map(async ([id, p]) => [id, await statusOf(p)] as const));
    const { bavail, blocks, bsize } = statfsSync(o.local), disk = { free: bavail * bsize, size: blocks * bsize };
    return { disk, printers: Object.fromEntries(printers) };
  };
  const json = (res: ServerResponse, body: unknown) => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body)); };
  const at = (req: IncomingMessage) => {
    const [path, query] = [req.url!.split('?', 1)[0], req.url!.includes('?') ? req.url!.slice(req.url!.indexOf('?')) : ''];
    const [, first, second = ''] = path.split('/'), named = Object.hasOwn(o.printers, second) ? second : null;
    return { path, query, first, second, printer: named && o.printers[named], name: named, rest: path.slice(first.length + second.length + 2) };
  };

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { path, query, first, printer, name, rest } = at(req);
    if (path === '/health') return json(res, { ok: true });
    const from = whose(req, o.origins);
    if (!from) return sayError(res, 421, 'This server has another address.');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (to: (q: IncomingMessage, s: ServerResponse) => void, url: string) => { req.url = url; to(req, res); };
    const strange = () => sayError(res, 403, 'Only the workshop\u2019s own page can do that.');

    if (first === 'sim' && name && printer) {
      if (rest === '') { res.writeHead(308, { Location: `${path}/${query}` }); res.end(); return; }
      if (MOONRAKER.test(rest)) return from === 'ours' ? pass(req, res, printer.moonraker, rest + query, `SIM ${name} isn't running.`) : strange();
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
      if (extname(rest)) return send(files.mainsail, `/${name}${rest}`);
      const s = await statusOf(printer);   // anything else is a page of Mainsail's
      if (s.answers) return send(files.mainsail, `/${name}/index.html`);
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(offPage(name, !!s.wanted, s.text || (s.wanted ? 'This takes a few seconds.' : 'It uses no processor time while it\u2019s off.'))); return;
    }
    if (first === 'printers' && name && printer && /^\/(on|off|restart)$/.test(rest)) {
      if (from !== 'ours') return strange();
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return sayError(res, 405, 'POST only.'); }
      return pass(req, res, printer.control, rest, `SIM ${name}'s container doesn't answer.`);
    }
    if (first === 'quicklook') return from === 'ours' ? pass(req, res, o.quicklook, path.slice('/quicklook'.length) + query, 'Quick look isn\u2019t running.') : strange();
    if (path === '/workshop.json') return json(res, await status());
    if (first === 'local') return send(files.local, path.slice('/local'.length));
    if (first === 'catalog') return send(files.catalog, path.slice('/catalog'.length));
    res.setHeader('Content-Security-Policy', CSP);
    if (first === 'orca') res.setHeader('Content-Disposition', 'attachment');
    return send(files.page, path === '/' ? '/index.html' : path);
  }

  const server = createServer((req, res) => { answer(req, res).catch((e) => { console.error(e); sayError(res, 500, 'That went wrong. See the app\u2019s log.'); }); });
  server.on('upgrade', (req, socket, head) => {
    const { query, first, printer, rest } = at(req), no = (code: string) => { socket.on('error', () => {}); socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (whose(req, o.origins) !== 'ours') return no('403 Forbidden');
    if (printer && first === 'state' && rest === '') return passSocket(req, socket, head, printer.state, '/state' + query);
    if (printer && first === 'sim' && rest === '/websocket') return passSocket(req, socket, head, printer.moonraker, rest + query);
    no('404 Not Found');
  });
  server.requestTimeout = 0;            // a big file over a slow connection
  server.keepAliveTimeout = 180_000;    // a browser never picks a connection that's closing
  return server;
}
