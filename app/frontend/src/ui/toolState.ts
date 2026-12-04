import { MAX_BRUSH, MIN_BRUSH } from '../canvas/brush';
import { PALETTE } from '../canvas/palette';
import type { Rgb } from '../contract';

export type Tool = 'inspect' | 'brush';

const clampBrush = (n: number): number => Math.min(MAX_BRUSH, Math.max(MIN_BRUSH, Math.round(n)));

/** Current tool, brush size (width x height) and color, shared by the toolbar and the canvas. */
export class ToolState {
  tool: Tool = 'inspect';
  width = 3;
  height = 3;
  color: Rgb = PALETTE[5]!;
  private listeners = new Set<() => void>();

  setTool(t: Tool): void {
    this.tool = t;
    this.emit();
  }
  /** Both sides at once (keyboard `[` / `]`, tests). */
  setSize(width: number, height = width): void {
    this.width = clampBrush(width);
    this.height = clampBrush(height);
    this.emit();
  }
  setWidth(n: number): void {
    this.setSize(n, this.height);
  }
  setHeight(n: number): void {
    this.setSize(this.width, n);
  }
  setColor(c: Rgb): void {
    this.color = c;
    this.emit();
  }
  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    this.listeners.forEach((cb) => cb());
  }
}
