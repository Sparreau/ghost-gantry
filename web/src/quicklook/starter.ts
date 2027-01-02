// Asks the page's own server for a quick look of a file. See web/server/quicklook.ts.
import type { QuickIndex } from './format.ts';

export interface Job {
  id: string;
  printer: string;
  file: string;
  stage: 'receiving' | 'preparing' | 'working' | 'done' | 'failed' | 'canceled';
  /** What to open, from `working` on. */
  name: string | null;
  /** Why it failed, or what it's doing first. */
  text: string | null;
}

export interface StartOptions { waitForCompletion?: boolean; service?: string; onStage?(stage: Job['stage'], sent: number, doing: string | null): void }

async function answer<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => null) as { error?: string } | null;
  if (!r.ok) throw new Error(body?.error ?? `The page\u2019s server answered ${r.status}`);
  return body as T;
}

/** What there is for a printer: finished ones, the one being made, and the last one that failed. */
export async function quickLooks(printer: string, folder = '/local/quicklook'): Promise<QuickIndex> {
  const r = await fetch(`${folder}/${encodeURIComponent(printer)}/index.json`, { cache: 'no-store' });
  return r.status === 404 ? { results: [], making: null, failed: null } : answer<QuickIndex>(r);
}

/** The last one asked for from a page, or null. */
export const quickLookJob = async (service = '/quicklook', id?: string): Promise<Job | null> => answer<Job | null>(await fetch(`${service}/job${id ? '?id=' + encodeURIComponent(id) : ''}`, { cache: 'no-store' }));

/** The file on its way to the server. */
let accepted: string | undefined;
let sending: XMLHttpRequest | null = null;

/** Stops it, whatever it's doing. It's gone when its stage is `canceled`. */
export async function cancelQuickLook(id = accepted, service = '/quicklook'): Promise<Job | null> {
  // Here first: if only the server hung up, Chrome would send the file again by itself, and it would be made after all.
  if (!id && sending) { sending.abort(); return null; }
  if (!id) throw new Error("No Quick Look selected.");
  return answer<Job | null>(await fetch(`${service}/cancel?id=${encodeURIComponent(id)}`, { method: 'POST' }));
}

/** Sends a G-code file, and gives the name to open as soon as there's something to see. Fails with a
 * sentence if it can't be made or was canceled. `onStage` also hears how much was sent, 0 to 1. */
export async function makeQuickLook(printer: string, file: File | Blob, name = (file as File).name ?? 'print.gcode', options: StartOptions = {}): Promise<string> {
  const service = options.service ?? '/quicklook';
  // Asked first: a refusal while the file is still on its way reaches the page as a broken connection, without the reason.
  const other = await quickLookJob(service);
  if (other && ['receiving', 'preparing', 'working'].includes(other.stage)) throw new Error(`One is already being made: ${other.file} for SIM ${other.printer}.`);
  accepted = undefined;
  let job = await new Promise<Job>((done, fail) => {
    const r = (sending = new XMLHttpRequest());   // fetch can't say how much was sent
    r.onabort = () => fail(new Error('The quick look was canceled.')); r.onloadend = () => { if (sending === r) sending = null; };
    r.open('POST', `${service}/start?${new URLSearchParams({ printer })}`);
    r.setRequestHeader('X-File-Name', encodeURIComponent(name)); r.setRequestHeader('Content-Type', 'application/octet-stream');
    r.upload.onprogress = (e) => { if (e.lengthComputable) options.onStage?.('receiving', e.loaded / e.total, null); };
    r.onerror = () => fail(new Error('The quick look was canceled, or the page\u2019s server stopped.'));
    r.onload = () => { let body: any = null; try { body = JSON.parse(r.responseText); } catch { /* below */ } if (r.status === 202) done(body); else fail(new Error(body?.error ?? `The page\u2019s server answered ${r.status}`)); };
    r.send(file);
  });
  accepted = job.id;
  for (let said = ''; ; ) {
    if (`${job.stage} ${job.text}` !== said) { said = `${job.stage} ${job.text}`; options.onStage?.(job.stage, 1, job.text); }
    if (job.stage === 'failed') throw new Error(job.text ?? 'It failed');
    if (job.stage === 'canceled') throw new Error('The quick look was canceled.');
    if (job.name && (!options.waitForCompletion || job.stage === 'done')) return job.name;
    await new Promise((r) => setTimeout(r, 300));
    const now = await quickLookJob(service, job.id);
    if (!now) throw new Error('The page\u2019s server started again, and the quick look with it.');
    if (now.id !== job.id || now.printer !== printer || now.file !== job.file) throw new Error('The job changed before it could be opened.');
    job = now;
  }
}
