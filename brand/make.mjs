// Makes every picture of the logo: node brand/make.mjs. It needs web's packages (npm ci in web/) and Chrome, and gets the
// typeface, Tomorrow (SIL Open Font License), from Google Fonts. ghost.frag draws the ghost.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..'), require = createRequire(join(ROOT, 'web/package.json')), { chromium } = require('playwright-core');
const TEAL = '#35d6c4', GOLD = '#ffc14d', WHITE = '#eafffb', DARK = '#0d181d', DEEP = '#0c3b3d', HEX = 'M50 0L93.3 25V75L50 100L6.7 75V25Z';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });

/** The ghost as a picture. Fewer lines are for small sizes, where many would turn into gray. */
async function ghost(size, lines) {
  const page = await browser.newPage();
  const url = await page.evaluate(([src, size, lines]) => {
    const c = document.createElement('canvas'); c.width = c.height = size;
    const g = c.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true }), p = g.createProgram();
    for (const [kind, text] of [[g.VERTEX_SHADER, '#version 300 es\nvoid main(){vec2 p=vec2(gl_VertexID%2,gl_VertexID/2)*4.-1.;gl_Position=vec4(p,0,1);}'], [g.FRAGMENT_SHADER, src]]) {
      const s = g.createShader(kind); g.shaderSource(s, text); g.compileShader(s); if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s)); g.attachShader(p, s);
    }
    g.linkProgram(p); g.useProgram(p); const at = (n) => g.getUniformLocation(p, n);
    g.uniform2f(at('R'), size, size); g.uniform3f(at('base'), .66, .86, .83); g.uniform3f(at('rim'), .15, 1, .88); g.uniform3f(at('eye'), 1, .7, .18);
    g.uniform1f(at('lines'), lines); g.uniform1f(at('lean'), 1.05); g.uniform1f(at('mood'), .55); g.enable(g.SCISSOR_TEST);
    for (let y = 0; y < size; y += 64) { g.scissor(0, y, size, 64); g.drawArrays(g.TRIANGLES, 0, 3); g.finish(); }
    return c.toDataURL();
  }, [readFileSync(join(import.meta.dirname, 'ghost.frag'), 'utf8'), size, lines]);
  await page.close(); return url;
}
const fine = await ghost(1200, 26), bold = await ghost(600, 13);

const svg = (inside) => `<svg style="position:absolute;inset:0;overflow:visible" width="900" height="420">${inside}</svg>`;
const hex = (x, y, k, w = 3.6, line = GOLD) => `<g transform="translate(${x} ${y}) skewX(-7) scale(${k})"><path d="${HEX}" fill="${DEEP}" stroke="${line}" stroke-width="${w}"/><path d="${HEX}" transform="translate(50 50) scale(.86) translate(-50 -50)" fill="none" stroke="${line}" stroke-width=".9" opacity=".5"/></g>`;
const spook = (x, y, w, from = fine) => `<img src="${from}" style="position:absolute;left:${x}px;top:${y}px;width:${w}px;filter:drop-shadow(0 ${w / 48}px ${w / 32}px rgb(0 0 0/.5))">`;
const cells = [...Array(16)].flatMap((_, r) => [...Array(28)].map((_, c) => `<path d="${HEX}" transform="translate(${c * 55 + (r % 2) * 27.5 - 40} ${r * 47.6 - 34}) scale(.6)"/>`)).join('');
const pattern = (o = .15) => `<g fill="none" stroke="${TEAL}" stroke-width="3.4" opacity="${o}">${cells}</g>`;
const plate = (path, marks) => `<clipPath id="plate"><path d="${path}"/></clipPath><g clip-path="url(#plate)"><path d="M0 0H900V420H0Z" fill="${DARK}"/>${pattern()}</g><path d="${path}" fill="none" stroke="${TEAL}" stroke-width="5"/><path d="${marks}" stroke="${GOLD}" stroke-width="10.500" fill="none"/>`;
const FONT = 'font:italic 900 1px/1 Tomorrow;white-space:nowrap;', G = (more = '') => `<span style="font-size:1.42em;line-height:.74;color:${GOLD};letter-spacing:-.03em;${more}">G</span>`;
const two = (x, y, size) => `<div style="position:absolute;left:${x}px;top:${y}px"><div style="${FONT}font-size:${size}px;line-height:1.06;color:${WHITE}">${G()}HOST</div><div style="${FONT}font-size:${size}px;line-height:1.06;color:${TEAL};margin:.12em 0 0 -.255em">${G()}ANTRY</div></div>`;
const one = (x, y, size) => `<div style="position:absolute;left:${x}px;top:${y}px;${FONT}font-size:${size}px;color:${WHITE}">${G()}HOST${G('margin-left:.16em')}<span style="color:${TEAL}">ANTRY</span></div>`;

const main = svg(plate('M80 46H888L851 310L806 374H0L37 110Z', 'M888 46H780M0 374H108') + hex(75, 60, 3)) + spook(42, 28, 380) + two(400, 111, 76);
const slim = svg(plate('M66 118H893L874 254L843 298H6L25 162Z', 'M893 118H815M6 298H84') + hex(48, 92, 2.25, 4)) + spook(20, 64, 290) + one(288, 176, 54);
const icon = (from, w) => `<svg style="position:absolute;inset:0;overflow:visible" width="256" height="256">${hex(20, 12, 2.32, w)}</svg>` + spook(-14, -20, 300, from);
const wide = (w, h, inside) => `<div style="position:absolute;inset:0;background:linear-gradient(115deg,#0a1216,#0d3b3b);overflow:hidden"><svg style="position:absolute;inset:0" width="${w}" height="${h}">${pattern(.16)}</svg>${inside}</div>`;
const line = (x, y, size, color, text) => `<div style="position:absolute;left:${x}px;top:${y}px;font:600 ${size}px/1.3 'Segoe UI',system-ui,sans-serif;color:${color};white-space:nowrap">${text}</div>`;
const free = (x, y, k) => `<div style="position:absolute;left:${x}px;top:${y}px;width:900px;height:420px;transform:scale(${k});transform-origin:0 0">${svg(hex(75, 60, 3))}${spook(42, 28, 380)}${two(400, 111, 76)}</div>`;

const page = await browser.newPage();
async function save(file, w, h, scale, html, move = '') {
  await page.close().catch(() => {}); const p = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
  await p.setContent(`<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Tomorrow:ital,wght@1,900"><body style="margin:0"><div style="position:absolute;width:${w}px;height:${h}px;${move}">${html}</div>`, { waitUntil: 'networkidle' });
  await p.evaluate(() => document.fonts.load('italic 900 60px Tomorrow').then((f) => { if (!f.length) throw new Error('no typeface: is there an internet connection?'); return document.fonts.ready; }));
  const to = join(ROOT, file); mkdirSync(join(to, '..'), { recursive: true }); writeFileSync(to, await p.screenshot({ omitBackground: true })); await p.close();
  console.log(file, `${Math.round(statSync(to).size / 1024)} KB`);
}
await save('brand/logo.png', 900, 360, 1.5, main, 'top:-30px');
await save('brand/logo-slim.png', 900, 250, 1.2, slim, 'top:-82px');
await save('brand/icon-512.png', 256, 256, 2, icon(fine, 4.2));
await save('brand/banner.png', 1280, 400, 1, wide(1280, 400, free(40, -10, 1) + line(890, 128, 31, WHITE, 'A Voron 2.4<br>that isn\'t there,<br>running the Klipper<br>that is.')));
await save('brand/social-card.png', 1280, 640, 1, wide(1280, 640, free(105, 25, 1.18) + line(110, 520, 38, WHITE, 'A Voron 2.4 that isn\'t there, running the Klipper that is.')));
await save('web/public/logo.png', 900, 250, .6, slim, 'top:-82px');
await save('web/public/icon.png', 256, 256, .25, icon(bold, 7));
await browser.close();
