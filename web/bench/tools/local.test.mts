// node --test tools/local.test.mts     the shared folder and lock, in the main checkout and in a worktree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';

test('local/ is in the main checkout, beside .git', async () => {
  const { LOCAL } = await import('./local.mts');
  assert.equal(basename(LOCAL), 'local');
  assert.ok(existsSync(join(dirname(LOCAL), '.git', 'HEAD')), `${LOCAL} isn't in the main checkout`);
});

test('the lock is taken once, waited for and let go', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gg-lock-'));
  process.env.DW_LOCAL = folder;
  try {
    const { gpuLock } = await import(`./local.mts?${Date.now()}`);
    const release = await gpuLock('first');
    let got = false;
    const second = gpuLock('second').then((r: () => void) => { got = true; return r; });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(got, false);
    assert.match(readFileSync(join(folder, 'gpu.lock'), 'utf8'), /^first /);
    release();
    (await second)();
    assert.ok(!existsSync(join(folder, 'gpu.lock')));
  } finally {
    delete process.env.DW_LOCAL;
    rmSync(folder, { recursive: true, force: true });
  }
});

test('only an abandoned or expired anonymous lock can be reclaimed', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gg-lock-'));
  process.env.DW_LOCAL = folder;
  const file = join(folder, 'gpu.lock');
  try {
    const { gpuLock } = await import(`./local.mts?left-${Date.now()}`);
    /** Whether the lock can be had right away, with this one in the way. */
    const free = async (text: string, minutesOld = 0) => {
      writeFileSync(file, text);
      const then = new Date(Date.now() - minutesOld * 60_000);
      utimesSync(file, then, then);
      const waiting: Promise<() => void> = gpuLock('next');
      const got = await Promise.race([waiting.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))]);
      rmSync(file, { force: true });
      (await waiting)();
      return got;
    };
    const now = new Date().toISOString();
    assert.equal(await free(`a test ${process.pid} ${now}\n`, 21), false, 'a long measurement is still running');
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    assert.equal(await free(`a test ${ended} ${now}\n`), true, 'its program has ended');
    assert.equal(await free(`a test ${process.pid} ${now}\n`), false, 'its program is running');
    assert.equal(await free(`by hand, started ${now}\n`), false, 'no process number');
    assert.equal(await free(`by hand, started ${now}\n`, 21), true, 'old');
  } finally {
    delete process.env.DW_LOCAL;
    rmSync(folder, { recursive: true, force: true });
  }
});
