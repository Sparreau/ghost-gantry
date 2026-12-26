// Small helpers for building the page's controls.
export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & Record<string, any> = {}, ...kids: (Node | string | null)[]) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k in n && k !== 'list') (n as any)[k] = v; else n.setAttribute(k, String(v)); }
  n.append(...kids.filter((k): k is Node | string => k !== null));
  return n;
};

/** Changes a node's text only when it's different, so the browser has nothing to lay out again. */
export const put = (n: HTMLElement, text: string) => { if (n.textContent !== text) n.textContent = text; };

const SHAPES: Record<string, string> = {
  play: 'M5 3.2v9.6l8-4.8z', pause: 'M4.5 3h2.6v10H4.5zM8.9 3h2.6v10H8.9z', back: 'M11 3.2v9.6L4 8z', reverse: 'M8.2 3.6v8.8L2 8zM14.2 3.6v8.8L8 8z',
  stepBack: 'M4 3h1.8v10H4zM12.5 3.2v9.6L6.4 8z', stepOn: 'M10.2 3H12v10h-1.8zM3.5 3.2v9.6L9.6 8z', close: 'M4 4l8 8M12 4l-8 8',
  loud: 'M2 6v4h2.7L8.5 13.2V2.8L4.7 6zM10.2 5.2a3.6 3.6 0 0 1 0 5.6l.9 1.1a5 5 0 0 0 0-7.8z', quiet: 'M2 6v4h2.7L8.5 13.2V2.8L4.7 6zM10 6.4l1-1 1.5 1.5L14 5.4l1 1L13.5 7.9 15 9.4l-1 1-1.5-1.5L11 10.4l-1-1 1.5-1.5z',
};
export function icon(name: keyof typeof SHAPES) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  s.setAttribute('viewBox', '0 0 16 16'); s.setAttribute('aria-hidden', 'true'); p.setAttribute('d', SHAPES[name]);
  if (name === 'close') { p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.6'); p.setAttribute('fill', 'none'); }
  s.append(p); return s;
}

export const clock = (s: number) => {
  s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};
