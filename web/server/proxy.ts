// Passes a request or a WebSocket on to another program inside the app. Used by serve.ts.
import { request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export interface Target { host: string; port: number }

/** What says where a request came from. serve.ts has already judged that. Moonraker and `simd` decide by the
 * address that asks, which has to be this server's own; and Moonraker would believe a made-up `X-Real-IP`. */
const ORIGINS = /^(origin|referer|forwarded|via|x-forwarded-.*|x-real-ip|sec-fetch-.*|sec-websocket-origin|cookie)$/;
/** Meant for one connection only (RFC 9110, 7.6.1). */
const HOP = /^(connection|keep-alive|proxy-.*|te|trailer|upgrade)$/;

const ours = (headers: IncomingHttpHeaders, to: Target) =>
  ({ ...Object.fromEntries(Object.entries(headers).filter(([k]) => !ORIGINS.test(k) && !HOP.test(k))), host: `${to.host}:${to.port}` });

export function sayError(res: ServerResponse, code: number, message: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(res.req.complete ? {} : { Connection: 'close' }) });
  res.end(JSON.stringify({ error: { code, message } }));   // the shape Moonraker's own errors have
}

/** Nothing here gives up waiting: Moonraker answers a G-code request when the G-code is done, which takes hours. */
export function pass(req: IncomingMessage, res: ServerResponse, to: Target, path: string, down: string): void {
  // A new connection each time: one that's kept could be closing at the other end just then.
  const out = request({ ...to, path, method: req.method, headers: ours(req.headers, to), agent: false }, (a) => {
    res.writeHead(a.statusCode!, Object.fromEntries(Object.entries(a.headers).filter(([k]) => !HOP.test(k))));
    a.on('error', () => res.destroy()); a.pipe(res);
  });
  out.on('error', () => sayError(res, 502, down));
  res.on('close', () => { if (!res.writableFinished) out.destroy(); });
  req.pipe(out);
}

export function passSocket(req: IncomingMessage, socket: Duplex, head: Buffer, to: Target, path: string): void {
  const end = (code: string) => socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  const out = request({ ...to, path, headers: { ...ours(req.headers, to), connection: 'Upgrade', upgrade: 'websocket' }, agent: false });
  socket.on('error', () => out.destroy());
  out.on('error', () => end('502 Bad Gateway'));
  out.on('response', (a) => { a.resume(); end(`${a.statusCode} ${a.statusMessage}`); });
  out.on('upgrade', (a, inner, first) => {
    const lines = [`HTTP/1.1 101 ${a.statusMessage}`];
    for (let i = 0; i < a.rawHeaders.length; i += 2) lines.push(`${a.rawHeaders[i]}: ${a.rawHeaders[i + 1]}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    for (const s of [socket as Socket, inner as Socket]) { s.setTimeout?.(0); s.setNoDelay?.(true); s.setKeepAlive?.(true, 30_000); }
    if (first.length) socket.write(first);
    if (head.length) inner.write(head);
    inner.pipe(socket); socket.pipe(inner);
    for (const [a, b] of [[socket, inner], [inner, socket]]) { a.on('error', () => b.destroy()); a.on('close', () => b.destroy()); }
  });
  out.end();
}
