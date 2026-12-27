import { start } from './app/app';
import { PRINTERS, findPrinters, modelsCommand } from './app/printers';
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
  const box = document.createElement('div');
  if (e instanceof NoModels) {
    const say = (tag: string, text: string) => Object.assign(document.createElement(tag), { textContent: text });
    const mainsail = Object.assign(say('a', 'its Mainsail') as HTMLAnchorElement, { href: e.mainsail, target: '_blank', rel: 'noreferrer' });
    const also = say('p', 'The simulated printer works without them: open '); also.append(mainsail, '.');
    box.className = 'no-models';
    box.append(say('strong', `SIM ${e.printer} has no 3D models on this PC yet`),
      say('p', 'They\u2019re made from CAD that the parts\u2019 makers publish, so they can\u2019t come with this project. To download the CAD and make them, run this in the project folder, in a terminal. It takes a while, once:'),
      say('code', modelsCommand(e.printer)), say('p', 'Then reload this page.'), also);
    const [first] = PRINTERS;
    if (e.printer !== first.id) { const back = say('p', 'Or show '); back.append(Object.assign(say('a', `SIM ${first.id}`) as HTMLAnchorElement, { href: `/?printer=${first.id}` }), ' instead.'); box.append(back); }
    document.body.append(box);
    return;
  }
  box.className = 'failed';
  box.textContent = `The workshop couldn't start: ${e?.message ?? e}`;
  document.body.append(box);
});
