import { start } from './app/app';
import { PRINTERS, findPrinters, modelsCommand, printerUrl, startCommand, whatItDoes } from './app/printers';
import { SimulationPanel } from './ui/simulation';
import { LiveClient } from './live/client';
import { makeQuickLook } from './quicklook/starter';
import { el } from './ui/dom';
import { NoModels } from './model/load';

const boot = document.querySelector<HTMLElement>('.boot')!, view = document.querySelector<HTMLElement>('#view')!;
view.classList.add('waiting');
const wait = async (sim: Awaited<ReturnType<typeof start>>) => {
  // The first frame compiles the materials; show the picture once a few have been drawn.
  while (sim.frames < 4) await new Promise((r) => setTimeout(r, 60));
  view.classList.remove('waiting'); boot.classList.add('done');
  setTimeout(() => boot.remove(), 1000);   // once it has faded, so no screen reader finds it
};

findPrinters().then(() => start((text) => { boot.querySelector('span')!.textContent = text; })).then(wait).catch((e) => {
  console.error(e);
  boot.remove();
  const id = new URLSearchParams(location.search).get('printer') ?? localStorage.getItem('printer');
  const p = PRINTERS.find(entry => entry.id === id) ?? PRINTERS[0];
  if (!p) {
    document.body.append(el('div', { className: 'failed', textContent: String(e) }));
    return;
  }
  const choose = el('select', { 'aria-label': 'Simulated printer' }, ...PRINTERS.map(entry =>
    el('option', { textContent: `SIM ${entry.id}`, value: entry.id, selected: entry === p })));
  choose.onchange = () => location.assign(printerUrl(location.href, choose.value));
  const retry = el('button', { textContent: 'Retry 3D view', onclick: () => location.reload() });
  const box = el('main', { className: 'no-models' }, choose, retry);
  if (e instanceof NoModels) {
    box.append(el('p', {}, el('strong', { textContent: `SIM ${p.id} has no 3D models on this PC yet` })),
      el('p', {}, 'To build the models from the published CAD, run this in the project folder, then retry.'),
      el('code', { textContent: modelsCommand(p.id) }));
  } else {
    box.append(el('p', {}, `The 3D view couldn't start. ${e?.message ?? e}`));
  }
  const status = el('p', { role: 'status' }), error = el('p', { role: 'alert' });
  const command = startCommand(p);
  const launch = typeof command === 'string' ? el('code', { textContent: command })
    : el('button', { textContent: `Start SIM ${p.id}`, onclick: async () => {
      launch.setAttribute('disabled', '');
      try { await command(); } catch (err) { error.textContent = String(err); }
      finally { launch.removeAttribute('disabled'); }
    } });
  const live = new LiveClient({ url: p.state, backfill: 0, hz: 5, skipBeads: true });
  const controls = new SimulationPanel(args => {
    error.textContent = '';
    live.do('simulation', args).catch(err => { error.textContent = String(err); });
  });
  live.connect();
  setInterval(() => {
    launch.hidden = live.status === 'live';
    controls.update(live.status === 'live' ? live.simulation : undefined, live.pace);
  }, 200);
  async function check() {
    try {
      const state = await whatItDoes(p);
      status.textContent = state.down ?? state.doing ?? 'Connected to Klipper';
    } catch { status.textContent = 'Printer status unavailable'; }
    setTimeout(check, 2500);
  }
  void check();
  box.append(status, launch, el('a', { href: p.mainsail, target: '_blank', rel: 'noreferrer',
    textContent: `Open SIM ${p.id} in Mainsail` }), controls.root, error);
  const job = el('p', { role: 'status' });
  const file = el('input', { type: 'file', accept: '.gcode,.gco,.g', 'aria-label': 'Make a Quick Look' });
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    choose.disabled = file.disabled = retry.disabled = true;
    try {
      await makeQuickLook(p.id, selected, selected.name, {
        onStage: (stage, sent, text) => { job.textContent = text ?? (stage === 'receiving' ? `Sending ${Math.round(sent * 100)}%` : stage); },
        waitForCompletion: true,
      });
      job.textContent = `Saved a Quick Look of ${selected.name}. Open it in the 3D view.`;
    } catch (err) { job.textContent = String(err); }
    finally { choose.disabled = file.disabled = retry.disabled = false; file.value = ''; }
  };
  box.append(el('p', {}, 'Make a Quick Look from G-code here. Viewing it requires WebGPU and the printer models.'), file, job);
  document.body.append(box);
});
