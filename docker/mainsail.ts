// Makes a Mainsail for each printer that lives at /sim/<printer>/ instead of at an address of its own.
//   node mainsail.ts <Mainsail's released files> <out> <printers.json>
//
// Mainsail knows a path for Moonraker everywhere, but 2.13.2 loses the one in config.json on the way (it's
// saved as `route_prefix`, which nothing reads), and it has none for its own files. So those addresses change,
// and nothing else. Each change must fit the number of times given here: a new Mainsail with other code stops
// the build, rather than going wrong quietly on the page.
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [from, out, list] = process.argv.slice(2);
const printers = (JSON.parse(readFileSync(list, 'utf8')) as { id: string }[]).map((p) => p.id);

for (const printer of printers) {
  const base = `/sim/${printer}`, folder = join(out, printer), assets = join(folder, 'assets');
  cpSync(from, folder, { recursive: true });
  const named = (re: RegExp) => { const found = readdirSync(assets).filter((f) => re.test(f)); if (found.length !== 1) throw new Error(`${found.length} files are like ${re}`); return join(assets, found[0]); };
  const change = (file: string, changes: [RegExp, string, number][]) => {
    let text = readFileSync(file, 'utf8');
    for (const [what, to, times] of changes) {
      const found = text.match(what)?.length ?? 0;
      if (found !== times) throw new Error(`${file}: ${what} is there ${found} times, not ${times}. Mainsail has changed: look at docker/mainsail.ts`);
      text = text.replace(what, to);
    }
    writeFileSync(file, text);
  };
  change(join(folder, 'index.html'), [[/(href|src|content)="\/(?=assets\/|img\/|manifest)/g, `$1="${base}/`, 12], [/href="img\//g, `href="${base}/img/`, 1]]);
  change(named(/^index-.*\.js$/), [
    [/"modulepreload",(\w+)=function\((\w+)\)\{return"\/"\+\2\}/g, `"modulepreload",$1=function($2){return"${base}/"+$2}`, 1],
    [/\{base:"\/",mode:"history"/g, `{base:"${base}/",mode:"history"`, 1],
    [/const r="\/",n=await\(await fetch\("".concat\(r,"config\.json"\)\)\)/g, `const r="${base}/",n=await(await fetch("".concat(r,"config.json")))`, 1],
    [/\{\}\.VUE_APP_PATH\|\|""/g, `"${base}"`, 1],
    [/"\/(img\/|css\/themes\/)/g, `"${base}/$1`, 11],
  ]);
  change(named(/^index-.*\.css$/), [[/\(\/fonts\//g, `(${base}/fonts/`, 7]]);
  // An app that keeps itself in the browser would show the old version first after an update. It isn't needed here.
  change(named(/^virtual_pwa-register-.*\.js$/), [[/"serviceWorker"in navigator/g, 'false', 1]]);
  change(join(folder, 'manifest.webmanifest'), [[/"(src|start_url|scope)":"\//g, `"$1":"${base}/`, 5]]);
}
