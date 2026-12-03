import { MAX_BRUSH, MIN_BRUSH } from '../canvas/brush';
import { rgbToCss } from '../canvas/geometry';
import { PALETTE } from '../canvas/palette';
import type { DrawController, Notice } from '../draw/drawController';
import type { ToolState } from './toolState';

const TOAST_MS = 4000;
/** Older toasts go first past this count: a burst of notices never covers the canvas. */
const MAX_TOASTS = 3;

function mk<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class Toolbar {
  private inspectBtn = mk('button', 'tool', 'Inspect (V)');
  private brushBtn = mk('button', 'tool', 'Brush (B)');
  private widthInput = mk('input');
  private heightInput = mk('input');
  private swatches: HTMLButtonElement[] = [];
  private custom = mk('input');
  private quota = mk('div', 'quota muted');
  private banner = mk('div', 'banner hidden', 'Drawing is paused by an admin');
  private toasts = mk('div', 'toasts');
  private toastTimers = new Map<Element, ReturnType<typeof setTimeout>>();
  private draw: DrawController | undefined;
  private quotaTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(root: HTMLElement, private tools: ToolState) {
    const panel = mk('aside', 'toolbar');

    const modes = mk('div', 'row');
    modes.append(this.inspectBtn, this.brushBtn);
    this.inspectBtn.onclick = () => tools.setTool('inspect');
    this.brushBtn.onclick = () => tools.setTool('brush');

    // Two number fields (1 to MAX_BRUSH each). A value is applied as soon as it is valid; what is being typed
    // (empty, 0, out of range) is left alone, and normalised only when the field is left.
    const sizeField = (input: HTMLInputElement, label: string, set: (n: number) => void): HTMLLabelElement => {
      input.type = 'number';
      input.min = String(MIN_BRUSH);
      input.max = String(MAX_BRUSH);
      input.step = '1';
      input.className = 'size';
      input.oninput = () => {
        const n = Number(input.value);
        if (input.value !== '' && Number.isInteger(n) && n >= MIN_BRUSH && n <= MAX_BRUSH) set(n);
      };
      input.onchange = () => {
        if (input.value !== '' && Number.isFinite(Number(input.value))) set(Number(input.value)); // clamped by ToolState
        input.value = String(input === this.widthInput ? this.tools.width : this.tools.height); // even while focused
      };
      const l = mk('label', 'muted', label);
      l.append(input);
      return l;
    };
    const size = mk('div', 'row size-fields');
    size.title = `Brush size in pixels, ${MIN_BRUSH} to ${MAX_BRUSH.toLocaleString('en')} ([ and ] change both)`;
    size.append(
      mk('span', 'muted', 'Brush'),
      sizeField(this.widthInput, 'W ', (n) => tools.setWidth(n)),
      sizeField(this.heightInput, 'H ', (n) => tools.setHeight(n)),
    );

    const palette = mk('div', 'palette');
    for (const c of PALETTE) {
      const b = mk('button', 'swatch');
      b.style.background = rgbToCss(c);
      b.title = rgbToCss(c);
      b.onclick = () => tools.setColor(c);
      this.swatches.push(b);
      palette.append(b);
    }
    this.custom.type = 'color';
    this.custom.title = 'Custom color';
    this.custom.oninput = () => tools.setColor(parseInt(this.custom.value.slice(1), 16));

    panel.append(modes, size, palette, this.custom, this.quota);
    root.append(panel, this.banner, this.toasts);

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey) return;
      if (e.key === 'b') tools.setTool('brush');
      else if (e.key === 'v') tools.setTool('inspect');
      else if (e.key === '[') tools.setSize(tools.width - 1, tools.height - 1);
      else if (e.key === ']') tools.setSize(tools.width + 1, tools.height + 1);
    });

    tools.subscribe(() => this.syncTools());
    this.syncTools();
  }

  /** Reflects the draw controller state (quota, pause). */
  syncDraw(draw: DrawController): void {
    this.banner.classList.toggle('hidden', !draw.paused);
    this.draw = draw;
    this.renderQuota();
  }

  /**
   * The rate limit is a fixed window that starts at the first pixel drawn in it: the quota comes back whole when it
   * ends, not little by little. Without the countdown, a counter at 0 that is full again a second later looks broken.
   */
  private renderQuota(): void {
    clearTimeout(this.quotaTimer);
    const q = this.draw?.quota;
    if (!q) {
      this.quota.textContent = '';
      return;
    }
    const wait = q.resetAt === undefined ? 0 : Math.ceil((q.resetAt - Date.now()) / 1000);
    this.quota.textContent =
      `Pixels left: ${q.remaining.toLocaleString('en')} / ${q.limit.toLocaleString('en')} per minute` +
      (wait > 0 ? ` (full again in ${wait} s)` : '');
    // Next time the shown seconds change; the full quota itself comes from the channel when the window ends.
    if (wait > 0) this.quotaTimer = setTimeout(() => this.renderQuota(), (q.resetAt! - Date.now()) % 1000 || 1000);
  }

  toast(n: Notice): void {
    // The same message again only restarts its timer, it does not stack.
    const same = [...this.toasts.children].find((c) => c.textContent === n.text && c.classList.contains(n.level));
    const t = same ?? mk('div', `toast ${n.level}`, n.text);
    clearTimeout(this.toastTimers.get(t));
    this.toasts.append(t); // (re)placed last: the newest notice is at the end
    this.toastTimers.set(
      t,
      setTimeout(() => {
        t.remove();
        this.toastTimers.delete(t);
      }, TOAST_MS),
    );
    while (this.toasts.children.length > MAX_TOASTS) {
      const oldest = this.toasts.firstElementChild!;
      clearTimeout(this.toastTimers.get(oldest));
      this.toastTimers.delete(oldest);
      oldest.remove();
    }
  }

  private syncTools(): void {
    const { tool, width, height, color } = this.tools;
    this.inspectBtn.classList.toggle('active', tool === 'inspect');
    this.brushBtn.classList.toggle('active', tool === 'brush');
    for (const [input, value] of [
      [this.widthInput, width],
      [this.heightInput, height],
    ] as const) {
      // Not under the user's fingers: a field being typed in keeps its text until it is left.
      if (document.activeElement !== input) input.value = String(value);
      input.disabled = tool !== 'brush';
    }
    this.swatches.forEach((b, i) => b.classList.toggle('selected', PALETTE[i] === color));
    this.custom.value = rgbToCss(color);
  }
}
