// Lets the page make a quick look: it sends a G-code file, and firmware/quicklook/ works it out. One at a
// time, for the printers it's given, and only for this page. It runs inside Vite, and in the app as a
// service of its own (quicklook-app.ts).
//
//   GET  /quicklook/job?id=<id>                          omit id for the latest job
//   POST /quicklook/start?printer=voron-24              the file, with its name in `X-File-Name`
//   POST /quicklook/cancel?id=<id>
//   GET  /quicklook/older?printer=voron-24&name=cube    how a result is out of date, in sentences
//
// Nothing from the page is used as it comes. The printer is one of ours or it's refused; the file is written
// to a new folder under a name made here; and nothing goes through a shell.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export type Stage = 'receiving' | 'preparing' | 'working' | 'done' | 'failed' | 'canceled';
export interface Job {
  id: string;
  printer: string;
  /** The G-code file's name. */
  file: string;
  stage: Stage;
  /** What the result is called, as soon as it's known: from `working` on. */
  name: string | null;
  /** Why it failed, or what it's doing first. */
  text: string | null;
}

export interface QuickLookOptions {
  /** This checkout. */
  root: string;
  /** The main checkout's folder for big files. */
  local: string;
  /** Where a file from the page waits until it's done. Without it, a folder in `local`. */
  uploads?: string;
  printers: readonly string[];
  /** Where a printer's config is, if not in its own folder. */
  config?: (printer: string) => string;
  /** The program for a printer and a file. For tests. */
  command?: (printer: string, file: string) => [string, string[]];
  /** Milliseconds a canceled one gets to clean up after itself. */
  grace?: number;
  /** Whether a request may be answered. Without it, only this PC's own page. */
  allowed?: (req: IncomingMessage) => boolean;
}

const LARGEST = 2 ** 30, ENDED: Stage[] = ['done', 'failed', 'canceled'];
const RESULT = /^[A-Za-z0-9_-]{1,100}$/;

/** A name that's safe in a path, from whatever the page says the file is called. If anything had to go,
 * a piece of the content's hash keeps two such files apart. */
export function safeName(said: string, sha256: string): string {
  const last = said.split(/[\\/]/).pop() ?? '', stem = last.replace(/\.(gcode|gco|g)$/i, '');
  const safe = stem.replace(/[^A-Za-z0-9 ._()+-]+/g, '_').slice(0, 80).replace(/^[ ._-]+|[ .]+$/g, '');
  const taken = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(safe);
  return `${safe && safe === stem && !taken ? safe : `${taken || !safe ? 'print' : safe}-${sha256.slice(0, 8)}`}.gcode`;
}

/** Whether the disk is full, or the user's share of it: Node has no name for that one, error 122. */
export const noRoom = (e: unknown) => /^ENOSPC$|^EDQUOT$|error -122$/.test((e as NodeJS.ErrnoException)?.code ?? '');

/** Whether a request comes from a page of this very server, on this PC. A site open in another tab can send
 * requests here too, and one whose name points at this PC would even look like it's allowed to. */
export function fromThisPage(req: Pick<IncomingMessage, 'headers' | 'method'> & { socket: { remoteAddress?: string } }): boolean {
  const { host = '', origin } = req.headers, site = req.headers['sec-fetch-site'];
  if (!/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(req.socket.remoteAddress ?? '')) return false;
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  if (site && site !== 'same-origin') return false;
  return origin ? origin === `http://${host}` : req.method === 'GET';
}

/** One number for the whole description of a simulated printer. firmware/quicklook/shared.py's
 * `machine_sha256` writes the same one into a result; web/mock/quicklook.test.mts holds them together. */
const MACHINE = ['host.toml', 'build.toml', 'machine.toml', 'overrides.cfg', 'changer.config', 'config'];
export function machineSha256(folder: string, config = join(folder, 'config')): string {
  const at = (name: string) => name.startsWith('config') ? join(config, name.slice('config'.length)) : join(folder, name);
  const files = (name: string): string[] => { const s = statSync(at(name), { throwIfNoEntry: false }); return !s ? [] : s.isDirectory() ? readdirSync(at(name)).flatMap((f) => files(`${name}/${f}`)) : [name]; };
  const total = createHash('sha256');
  for (const name of MACHINE.flatMap(files).sort()) { const data = Buffer.from(readFileSync(at(name), 'latin1').replaceAll('\r\n', '\n'), 'latin1'); total.update(`${name} ${data.length}\n`).update(data); }
  return total.digest('hex');
}

export function quickLook(options: QuickLookOptions) {
  const known = options.printers;
  const command = options.command ?? ((printer, file) => ['uv', ['run', '--no-project', 'python', join(options.root, 'web', 'server', 'quicklook_run.py'), printer, file]] as [string, string[]]);
  let job: Job | null = null, child: ChildProcess | null = null, stop: (() => void) | null = null;

  const previous = new Map<string, Job>();
  const index = (printer: string) => join(options.local, 'quicklook', printer, 'index.json');
  const results = (printer: string) => JSON.parse(readFileSync(index(printer), 'utf8'));

  /** Runs it. The page hears of the end through `job`. */
  function work(mine: Job, folder: string, file: string) {
    const [program, args] = command(mine.printer, file);
    let said = '', printed = '', canceled = false, kill: ReturnType<typeof setTimeout> | undefined;
    const run = (child = spawn(program, args, { cwd: options.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    run.stdin!.on('error', () => {});
    run.stdout!.setEncoding('utf8').on('data', (d: string) => {
      printed = (printed + d).slice(-4000);
      if (mine.stage === 'preparing' && /^building\r?$/m.test(printed)) mine.text = 'Building the simulator first. That takes minutes the first time, then seconds.';
      // Its name, once the work starts. The list in index.json could be naming someone else's.
      const making = /^making (.+?)\r?$/m.exec(printed.slice(0, printed.lastIndexOf('\n') + 1))?.[1];
      if (mine.name === null && making && RESULT.test(making)) { mine.name = making; mine.stage = 'working'; mine.text = null; }
    });
    run.stderr!.setEncoding('utf8').on('data', (d: string) => { said = (said + d).slice(-4000); });
    stop = () => {
      if (canceled) return;
      canceled = true;
      run.stdin!.end();   // quicklook_run.py stops when this closes, and takes its containers with it
      kill = setTimeout(() => { if (process.platform === 'win32') execFile('taskkill', ['/PID', String(run.pid), '/T', '/F'], () => {}); else run.kill('SIGKILL'); }, options.grace ?? 20_000);
    };
    let over = false;
    const end = (code: number | null, why?: string) => {
      if (over) return;
      over = true; clearTimeout(kill);
      const last = (t: string) => t.trim().split(/\r?\n/).pop() ?? '';
      mine.text = null;
      if (code === 0) { mine.stage = 'done'; mine.name = basename(last(printed)).replace(/\.dwql$/, '') || mine.name; }
      else if (canceled) mine.stage = 'canceled';
      else { mine.stage = 'failed'; mine.text = why ?? (last(said).replace(/^quicklook: /, '') || `It stopped with code ${code}`); }
      child = stop = null;
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    };
    run.once('error', (e) => end(null, e.message)); run.once('close', (code) => end(code));
  }

  async function start(req: IncomingMessage, printer: string): Promise<Job> {
    let said = ''; try { said = decodeURIComponent(String(req.headers['x-file-name'] ?? '')); } catch { /* unnamed */ }
    if (job) {
      previous.set(job.id, job);
      if (previous.size > 16) previous.delete(previous.keys().next().value!);
    }
    const mine: Job = (job = { id: randomUUID(), printer, file: basename(said.replaceAll('\\', '/')).slice(0, 200) || 'print', stage: 'receiving', name: null, text: null });
    const folder = join(options.uploads ?? join(options.local, 'run', 'quicklook-page'), randomUUID()), hash = createHash('sha256');
    stop = () => { mine.stage = 'canceled'; req.destroy(); };
    try {
      mkdirSync(folder, { recursive: true });
      let bytes = 0;
      await pipeline(req, async function* (from: AsyncIterable<Buffer>) {
        for await (const part of from) { bytes += part.length; if (bytes > LARGEST) throw new Error('The file is larger than 1 GB.'); hash.update(part); yield part; }
      }, createWriteStream(join(folder, 'part')));
      if (!bytes) throw new Error('The file is empty.');
      if (mine.stage !== 'receiving') throw new Error('Canceled.');
      const file = join(folder, safeName(said, hash.digest('hex')));
      renameSync(join(folder, 'part'), file);
      mine.stage = 'preparing';
      work(mine, folder, file);
    } catch (e) {
      stop = null; if (req.destroyed && !req.complete) mine.stage = 'canceled';   // the page took it back, or was closed
      if (mine.stage !== 'canceled') { mine.stage = 'failed'; mine.text = e instanceof Error ? e.message : String(e); }
      if (noRoom(e)) { mine.text = 'There\u2019s no room left for it on the disk.'; e = new Error(mine.text); }
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      throw e;
    }
    return mine;
  }

  function older(printer: string, name: string): string[] | null {
    let made: any; try { made = results(printer).results.find((r: any) => r.name === name)?.made; } catch { /* none */ }
    if (!made) return null;
    return made.machine_sha256 === machineSha256(join(options.root, 'printers', printer), options.config?.(printer)) ? [] : ['Made with an older config or description of the simulated printer.'];
  }

  const busy = () => job !== null && !ENDED.includes(job.stage);
  return {
    get job() { return job; },
    /** Stops what's running, for when the server closes. */
    close() { stop?.(); },
    async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const say = (code: number, body: unknown) => {
        // An answer before the whole file has come would leave the rest of it on the way.
        if (!req.complete && req.method === 'POST') res.setHeader('Connection', 'close');
        res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body));
      };
      const refuse = (code: number, error: string) => say(code, { error });
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1'), what = `${req.method} ${url.pathname}`;
        if (!(options.allowed ?? fromThisPage)(req)) return refuse(403, 'Only the workshop\u2019s own page on this PC can do that.');
        const printer = known.find((p) => p === url.searchParams.get('printer'));
        const id = url.searchParams.get('id');
        if (what === 'GET /job') return say(200, !id || job?.id === id ? job : previous.get(id) ?? null);
        if (what === 'POST /cancel') {
          if (!id || job?.id !== id) return refuse(409, 'That job is no longer current.');
          if (busy()) stop?.();
          return say(200, job);
        }
        if (what === 'GET /older') {
          const name = url.searchParams.get('name') ?? '', found = printer && RESULT.test(name) ? older(printer, name) : null;
          return found ? say(200, found) : refuse(404, 'There is no such quick look.');
        }
        if (what === 'POST /start') {
          if (!printer) return refuse(400, `The printer must be one of ${known.join(', ')}.`);
          if (busy()) return refuse(409, `One is already being made: ${job!.file} for SIM ${job!.printer}.`);
          return say(202, await start(req, printer));
        }
        return refuse(404, 'There is nothing here.');
      } catch (e) { if (!res.headersSent && !res.destroyed) refuse(400, e instanceof Error ? e.message : String(e)); }
    },
  };
}

