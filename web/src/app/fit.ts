// Keeps the picture as big as the window and as sharp as the screen. Windows' scaling makes a page's
// pixels bigger than the screen's: at 125% a 3440 pixel wide screen is a 2752 pixel wide page.

/** The parts of `window` this needs. */
export interface Screen {
  innerWidth: number; innerHeight: number; devicePixelRatio: number;
  addEventListener(type: 'resize', then: () => void): void;
  matchMedia(query: string): { addEventListener(type: 'change', then: () => void, how: { once: boolean }): void };
}
interface Drawing { setPixelRatio(ratio: number): void; setSize(width: number, height: number): void }
interface Lens { aspect: number; updateProjectionMatrix(): void }

export class Fit {
  /** Called after the picture changed size. */
  changed: () => void = () => {};
  private screen: Screen; private drawing: Drawing; private lens: Lens; private limit: number;

  /** Listens from the start: loading takes long enough to resize the window. `limit` is the most pixels to draw. */
  constructor(screen: Screen, drawing: Drawing, lens: Lens, limit: number) {
    this.screen = screen; this.drawing = drawing; this.lens = lens; this.limit = limit;
    this.now(); this.watchScreen();
    screen.addEventListener('resize', () => this.now());
  }

  /** The most pixels to draw. A picture that would take more is drawn smaller and stretched. */
  set most(limit: number) { if (limit !== this.limit) { this.limit = limit; this.now(); } }

  get ratio() {
    const { innerWidth: w, innerHeight: h, devicePixelRatio } = this.screen;
    return Math.min(devicePixelRatio || 1, Math.sqrt(this.limit / Math.max(w * h, 1)));
  }

  private now() {
    const { innerWidth: w, innerHeight: h } = this.screen;
    if (!w || !h) return;   // minimized
    this.drawing.setPixelRatio(this.ratio); this.drawing.setSize(w, h);
    this.lens.aspect = w / h; this.lens.updateProjectionMatrix();
    this.changed();
  }

  /** Moving the window to a screen with another scaling doesn't always resize it. */
  private watchScreen() {
    this.screen.matchMedia(`(resolution: ${this.screen.devicePixelRatio}dppx)`).addEventListener('change', () => { this.now(); this.watchScreen(); }, { once: true });
  }
}
