// The printer's small screen: 128 x 64 dots, drawn as Klipper's status page would look.
// Five columns a letter, top dot in the lowest bit.
const G: Record<string, string> = {
  ' ': '0000000000', '!': '00005f0000', '%': '2313086462', "'": '0008070300', '(': '001c224100', ')': '0041221c00',
  '+': '08083e0808', ',': '0080703000', '-': '0808080808', '.': '0000606000', '/': '2010080402',
  0: '3e5149453e', 1: '00427f4000', 2: '7249494946', 3: '2141494d33', 4: '1814127f10', 5: '2745454539', 6: '3c4a494931',
  7: '4121110907', 8: '3649494936', 9: '464949291e', ':': '0000140000', '=': '1414141414',
  A: '7c1211127c', B: '7f49494936', C: '3e41414122', D: '7f4141413e', E: '7f49494941', F: '7f09090901', G: '3e41415173',
  H: '7f0808087f', I: '00417f4100', J: '2040413f01', K: '7f08142241', L: '7f40404040', M: '7f021c027f', N: '7f0408107f',
  O: '3e4141413e', P: '7f09090906', Q: '3e4151215e', R: '7f09192946', S: '2649494932', T: '03017f0103', U: '3f4040403f',
  V: '1f2040201f', W: '3f4038403f', X: '6314081463', Y: '0304780403', Z: '6159494d43',
  a: '2054547840', b: '7f28444438', c: '3844444428', d: '384444287f', e: '3854545418', f: '00087e0902', g: '18a4a49c78',
  h: '7f08040478', i: '00447d4000', j: '2040403d00', k: '7f10284400', l: '00417f4000', m: '7c04780478', n: '7c08040478',
  o: '3844444438', p: 'fc18242418', q: '18242418fc', r: '7c08040408', s: '4854545424', t: '04043f4424', u: '3c4040207c',
  v: '1c2040201c', w: '3c4030403c', x: '4428102844', y: '4c9090907c', z: '4464544c44', '\u00b0': '0006090906',
};

export class Screen {
  readonly rows = Array.from({ length: 64 }, () => new Uint8Array(128));
  clear() { for (const r of this.rows) r.fill(0); }
  dot(x: number, y: number, on = 1) { if (x >= 0 && x < 128 && y >= 0 && y < 64) this.rows[y][x] = on; }
  box(x: number, y: number, w: number, h: number, fill = false) {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (fill || !i || !j || i === w - 1 || j === h - 1) this.dot(x + i, y + j);
  }
  text(x: number, y: number, s: string) {
    for (const ch of s) {
      const g = G[ch] ?? G[' '];
      for (let i = 0; i < 5; i++) {
        const col = parseInt(g.slice(i * 2, i * 2 + 2), 16);
        for (let j = 0; j < 8; j++) if ((col >> j) & 1) this.dot(x + i, y + j);
      }
      x += 6;
    }
  }
  /** Hex, rows from the top, leftmost dot in the highest bit. */
  hex(): string {
    let out = '';
    for (const r of this.rows) for (let x = 0; x < 128; x += 8) {
      let b = 0;
      for (let i = 0; i < 8; i++) b = (b << 1) | r[x + i];
      out += b.toString(16).padStart(2, '0');
    }
    return out;
  }
}
