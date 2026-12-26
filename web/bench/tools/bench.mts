// node tools/bench.mts [files...]     the repeatable benchmark; results go to local/bench/beads.json
//   --frames 240      per stretch of the camera path
//   --pace serial|raf (default both)   --approaches    also compare ways of drawing on one file
//   --ranges          only rewinding, replaying and layer scrubbing
//   --headed          a real full-screen window, with the screen's own refresh rate
// Every file gets a fresh Chrome, so memory and load times don't depend on the one before.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gpuLock, gpuMemoryMiB, LOCAL, open, ready } from './browser.mts';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    frames: { type: 'string', default: '240' },
    pace: { type: 'string' },
    approaches: { type: 'boolean', default: false },
    headed: { type: 'boolean', default: false },
    query: { type: 'string', default: '' },
    out: { type: 'string', default: 'beads.json' },
    quick: { type: 'boolean', default: false },
    ranges: { type: 'boolean', default: false },
  },
});
const files = positionals.length ? positionals : ['half', 'target-1_5m', 'p90', 'largest'];
const frames = Number(o.frames);
const paces = (o.pace ? [o.pace] : ['serial', 'raf']) as ('serial' | 'raf')[];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Graphics memory of one process tree, from Windows' own counters: other programs don't count. */
function processMemoryMiB(pid: number): number {
  const script = `
    $all = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Select-Object ProcessId, ParentProcessId
    $ids = @(${pid}); $n = 0
    while ($n -ne $ids.Count) { $n = $ids.Count; $ids += @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }) }
    $sum = 0
    (Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage').CounterSamples | ForEach-Object { if ($_.InstanceName -match '^pid_(\\d+)_' -and $ids -contains [int]$Matches[1]) { $sum += $_.CookedValue } }
    [math]::Round($sum / 1MB)`;
  try {
    return parseInt(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
      { stdio: ['ignore', 'pipe', 'ignore'] }).toString(), 10);
  } catch {
    return NaN;
  }
}

async function measure(file: string, query: string, legsOnly: boolean) {
  const before = gpuMemoryMiB();
  const s = await open({ headed: o.headed, vsync: o.headed });
  try {
    await ready(s.page, `${s.url}?bare=1&w=2560&h=1440&${query}`);
    const adapter = await s.page.evaluate(() => window.bench.adapter);
    const loaded = await s.page.evaluate((f) => window.bench.load(f), file);
    await s.page.evaluate(() => window.bench.prepare());
    const legs = [];
    for (const pace of o.ranges ? [] : paces) {
      for (const leg of ['full', 'approach', 'close', 'grazing', 'cutaway'] as const) {
        const r = await s.page.evaluate((l, n, p) => window.bench.runLeg(l, n, p), leg, frames, pace);
        legs.push({ pace, ...r });
        console.log(`  ${pace.padEnd(6)} ${leg.padEnd(9)} frame ${r.frameMs.join('/')}  gpu ${r.gpuMs.join('/')}  cpu ${r.cpuMs.join('/')}  drawn ${r.drawn} groups ${r.groups}`);
        console.log(`         passes ${JSON.stringify(r.passes)}\n         slowest ${r.slowest.join(" | ")}`);
      }
    }
    const memory = { nvidiaSmiMiB: gpuMemoryMiB() - before, processMiB: processMemoryMiB(s.browser.process()!.pid!) };
    const extra: Record<string, unknown> = {};
    if (!legsOnly) {
      for (const kind of ['layers', 'forward', 'back', 'jumps'] as const) {
        const r = await s.page.evaluate((k) => window.bench.runRange(k, 200), kind);
        extra[kind] = r;
        console.log(`  range  ${kind.padEnd(9)} frame ${r.frameMs.join('/')} worst ${r.worstMs} at ${r.worstStep}  gpu ${r.gpuMs.join('/')}  maps ${r.mapsMs.join('/')}`);
      }
      if (!o.ranges) {
        const g = await s.page.evaluate(() => window.bench.runGrowth(2000, 10, 0.6));
        extra.growth = g;
        console.log(`  growth ${JSON.stringify(g)}`);
      }
    }
    const errors = await s.page.evaluate(() => window.bench.errors);
    // A second visit: Chrome has kept the compiled shaders.
    let again = null;
    if (!legsOnly) {
      await ready(s.page, `${s.url}?bare=1&w=2560&h=1440&${query}`);
      again = await s.page.evaluate((f) => window.bench.load(f), file);
    }
    if (errors.length) console.log('  ERRORS', errors.join('\n').slice(0, 2000));
    return { file, query, adapter: adapter.description, loaded, again, memory, legs, ...extra, errors };
  } finally {
    await s.close();
  }
}

const unlock = await gpuLock('beads bench');
const results = [];
try {
  const jobs: [string, string, boolean][] = o.approaches
    ? files.flatMap((f) => [
        [f, 'post=0&technique=tubes&batch=1', true], [f, 'post=0&technique=tubes', true],
        [f, 'post=0&technique=boxes&batch=1', true], [f, 'post=0&technique=boxes', true],
        [f, 'post=0&technique=culled', true],
      ] as [string, string, boolean][])
    : files.map((f) => [f, o.query!, o.quick!]);
  for (const [file, query, legsOnly] of jobs) {
    console.log(`${file} ${query}`);
    const r = await measure(file, query, legsOnly);
    console.log(`  loaded ${JSON.stringify(r.loaded)}  again ${JSON.stringify(r.again)}  memory ${JSON.stringify(r.memory)}`);
    results.push(r);
    await sleep(1500);
  }
} finally {
  unlock();
}
const dir = join(LOCAL, 'bench');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, o.out!), JSON.stringify({ when: new Date().toISOString(), headed: o.headed, results }, null, 1));
