// The main checkout's local/ folder, shared by every worktree, and the lock on the graphics card in it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const git = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: here, encoding: 'utf8' }).trim();
export const LOCAL = process.env.DW_LOCAL ?? join(resolve(here, git), '..', 'local');

const STALE = 20 * 60_000;

/** Whether nobody holds this lock anymore: the program that made it has ended, or it's 20 minutes old.
 * A lock written by hand has no process number, so only its age counts. */
function leftBehind(file: string): boolean {
  try {
    if (Date.now() - statSync(file).mtimeMs > STALE) return true;
    const pid = Number(/ (\d+) \S+Z\n$/.exec(readFileSync(file, 'utf8'))?.[1]);
    if (pid) process.kill(pid, 0);    // signal 0 only asks whether it's there
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** One graphics measurement at a time on this PC (AGENTS.md). Call the result to let go. */
export async function gpuLock(who: string): Promise<() => void> {
  mkdirSync(LOCAL, { recursive: true });
  const file = join(LOCAL, 'gpu.lock');
  for (let told = false; ; ) {
    if (leftBehind(file)) rmSync(file, { force: true });
    try {
      writeFileSync(file, `${who} ${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx' });
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!told) console.error('waiting for the graphics card (gpu.lock)...');
    told = true;
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
  }
}
