// End to end of a brush stroke, without a browser: pointer events on the canvas -> Controls -> CanvasApp ->
// DrawController -> Api.draw, then the server's echo through the real-time channel -> TileManager -> the pixels
// are confirmed. Only the DOM (canvas, window) and the backend are faked; every class of the front is the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_DRAW_BATCH,
  TILE_SIZE,
  type Backend,
  type DrawPixel,
  type PixelDelta,
  type SessionState,
  type UserEvent,
} from '../contract';
import { DrawController } from '../draw/drawController';
import { ToolState } from '../ui/toolState';
import { CanvasApp } from './canvasApp';

const WIDTH = 800;
const HEIGHT = 600;

/** A 2D context that accepts every call and property (the rendering itself is not under test). */
function fakeContext(): CanvasRenderingContext2D {
  const props: Record<string | symbol, unknown> = {};
  return new Proxy(props, {
    get: (t, k) => (k in t ? t[k] : () => {}),
    set: (t, k, v) => ((t[k] = v), true),
  }) as unknown as CanvasRenderingContext2D;
}

class FakeCanvas extends EventTarget {
  width = 0;
  height = 0;
  style: Record<string, string> = {};
  parentElement = { clientWidth: WIDTH, clientHeight: HEIGHT };
  setPointerCapture(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0 };
  }
  getContext() {
    return fakeContext();
  }
}

type PointerInit = { id?: number; button?: number; x: number; y: number };
function pointer(el: EventTarget, type: string, { id = 1, button = 0, x, y }: PointerInit): void {
  el.dispatchEvent(Object.assign(new Event(type), { pointerId: id, button, clientX: x, clientY: y }));
}

/**
 * A backend that behaves like the real pipeline: a batch is accepted (202), then each pixel comes back as a delta
 * on its tile's listener, and the quota document is updated. `echo: false` keeps the pixels unanswered.
 */
function fakeBackend({ echo = true } = {}) {
  const tiles = new Map<string, Set<(d: PixelDelta[]) => void>>();
  const userListeners = new Set<(e: UserEvent) => void>();
  const sent: Array<{ pixels: DrawPixel[]; batchId: string }> = [];
  let t = 1_000;
  const LIMIT = 100_000;
  let used = 0;

  const draw = vi.fn(async (pixels: DrawPixel[], batchId: string) => {
    sent.push({ pixels, batchId });
    if (!echo) return;
    setTimeout(() => {
      used += pixels.length;
      userListeners.forEach((cb) => cb({ type: 'quota', remaining: LIMIT - used, limit: LIMIT }));
      const byTile = new Map<string, PixelDelta[]>();
      for (const p of pixels) {
        const k = `${Math.floor(p.x / TILE_SIZE)}_${Math.floor(p.y / TILE_SIZE)}`;
        if (!byTile.has(k)) byTile.set(k, []);
        byTile.get(k)!.push({ ...p, author: 'me', ts: ++t });
      }
      for (const [k, deltas] of byTile) tiles.get(k)?.forEach((cb) => cb(deltas));
    }, 50);
  });

  const backend: Backend = {
    tiles: { loadTile: async () => ({ rgba: null, version: 0 }) },
    realtime: {
      subscribeTile(tx, ty, cb) {
        const k = `${tx}_${ty}`;
        if (!tiles.has(k)) tiles.set(k, new Set());
        tiles.get(k)!.add(cb);
        return () => tiles.get(k)!.delete(cb);
      },
      subscribeSession(cb: (s: SessionState) => void) {
        cb({ paused: false, clearedAt: 0 });
        return () => {};
      },
      subscribeUserEvents(cb) {
        userListeners.add(cb);
        return () => userListeners.delete(cb);
      },
    },
    api: { draw, pixelInfo: async () => null },
  };
  return { backend, draw, sent, sentPixels: () => sent.flatMap((b) => b.pixels) };
}

function setup(opts?: { echo?: boolean }) {
  const { backend, draw, sent, sentPixels } = fakeBackend(opts);
  const canvas = new FakeCanvas();
  const tools = new ToolState();
  tools.setTool('brush');
  tools.setSize(1);
  const ctl = new DrawController(backend.api, backend.realtime, { onChange: () => {}, onNotice: () => {} });
  const app = new CanvasApp(
    canvas as unknown as HTMLCanvasElement,
    backend,
    { onSelect: () => {}, onHover: () => {}, onViewportChange: () => {}, onFrame: () => {} },
    ctl,
    tools,
  );
  return { app, canvas, ctl, tools, draw, sent, sentPixels };
}

/** Grid pixel under a screen point (the view opens centred on the grid at scale 4). */
function gridAt(app: CanvasApp, sx: number, sy: number) {
  const vp = app.viewport;
  return { x: Math.floor(vp.cx + (sx - vp.width / 2) / vp.scale), y: Math.floor(vp.cy + (sy - vp.height / 2) / vp.scale) };
}

const keys = (ps: Array<{ x: number; y: number }>) => ps.map((p) => `${p.x},${p.y}`).sort();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { devicePixelRatio: 1 }));
  vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
  vi.stubGlobal('ResizeObserver', class { observe(): void {} });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets the tiles load and subscribe (their promises and the first frame). */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(100);
}

describe('brush stroke, end to end', () => {
  it('sends nothing while the pointer is down, then the whole stroke on release, confirmed by the echo', async () => {
    const { app, canvas, ctl, draw, sentPixels } = setup();
    await settle();

    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    for (let x = 404; x <= 440; x += 4) pointer(canvas, 'pointermove', { x, y: 300 });
    await vi.advanceTimersByTimeAsync(10_000); // a slow stroke: the mouse stays down for 10 s

    expect(draw).not.toHaveBeenCalled();
    const start = gridAt(app, 400, 300);
    const expected = Array.from({ length: 11 }, (_, i) => ({ x: start.x + i, y: start.y }));
    expect(keys([...ctl.pending.values()])).toEqual(keys(expected)); // painted optimistically meanwhile

    pointer(canvas, 'pointerup', { x: 440, y: 300 });
    expect(draw).toHaveBeenCalledOnce();
    expect(keys(sentPixels())).toEqual(keys(expected));

    await vi.advanceTimersByTimeAsync(100); // the echo reaches the tile listener
    expect(ctl.pending.size).toBe(0);
    expect(app.stats.deltas).toBe(expected.length);
  });

  it('pointercancel ends the stroke and sends it', async () => {
    const { canvas, draw, sentPixels } = setup();
    await settle();
    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    pointer(canvas, 'pointermove', { x: 400, y: 312 });
    expect(draw).not.toHaveBeenCalled();
    pointer(canvas, 'pointercancel', { x: 400, y: 312 });
    expect(draw).toHaveBeenCalledOnce();
    expect(sentPixels()).toHaveLength(4);
  });

  it('a second finger turns the stroke into a pinch: what was drawn is sent, the pinch draws nothing', async () => {
    const { canvas, draw, sentPixels } = setup();
    await settle();
    pointer(canvas, 'pointerdown', { id: 1, x: 400, y: 300 });
    pointer(canvas, 'pointermove', { id: 1, x: 408, y: 300 });
    pointer(canvas, 'pointerdown', { id: 2, x: 500, y: 300 });
    expect(draw).toHaveBeenCalledOnce();
    expect(sentPixels()).toHaveLength(3);
    pointer(canvas, 'pointermove', { id: 1, x: 380, y: 300 });
    pointer(canvas, 'pointerup', { id: 2, x: 500, y: 300 });
    pointer(canvas, 'pointerup', { id: 1, x: 380, y: 300 });
    await vi.runAllTimersAsync();
    expect(draw).toHaveBeenCalledOnce();
  });

  it('each stroke is its own send', async () => {
    const { canvas, draw } = setup();
    await settle();
    for (const y of [300, 340]) {
      pointer(canvas, 'pointerdown', { x: 400, y });
      pointer(canvas, 'pointermove', { x: 420, y });
      pointer(canvas, 'pointerup', { x: 420, y });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('a long thick stroke is sent whole after release: every pixel once, none lost, all confirmed', async () => {
    const { app, canvas, ctl, tools, draw, sent, sentPixels } = setup();
    tools.setSize(8);
    await settle();

    pointer(canvas, 'pointerdown', { x: 200, y: 300 });
    for (let x = 204; x <= 600; x += 4) pointer(canvas, 'pointermove', { x, y: 300 + ((x / 4) % 7) });
    const painted = keys([...ctl.pending.values()]);
    expect(painted.length).toBeGreaterThan(MAX_DRAW_BATCH); // more than one batch
    expect(draw).not.toHaveBeenCalled();

    pointer(canvas, 'pointerup', { x: 600, y: 300 });
    await vi.runAllTimersAsync(); // paced batches, quota answers, echoes

    expect(sent.every((b) => b.pixels.length <= MAX_DRAW_BATCH)).toBe(true);
    expect(new Set(sent.map((b) => b.batchId)).size).toBe(sent.length);
    expect(keys(sentPixels())).toEqual(painted); // each pixel once, no gap
    expect(ctl.pending.size).toBe(0);
    expect(app.stats.deltas).toBe(painted.length);
  });

  it('a second stroke over the first one, before its echo, is sent whole and ends up on the tile', async () => {
    const { app, canvas, ctl, tools, sent } = setup();
    await settle();
    tools.setColor(0x0000ff);
    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    pointer(canvas, 'pointermove', { x: 420, y: 300 });
    pointer(canvas, 'pointerup', { x: 420, y: 300 });
    // Stroke 2 in another colour over the same pixels; stroke 1's echo (50 ms) arrives while the pointer is down.
    tools.setColor(0xff0000);
    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    pointer(canvas, 'pointermove', { x: 420, y: 300 });
    await vi.advanceTimersByTimeAsync(100);
    expect(app.stats.deltas).toBe(6); // stroke 1 is confirmed...
    expect([...ctl.pending.values()].every((p) => p.color === 0xff0000)).toBe(true); // ...stroke 2 still shown
    pointer(canvas, 'pointerup', { x: 420, y: 300 });
    await vi.runAllTimersAsync();
    expect(sent.map((b) => b.pixels.map((p) => p.color))).toEqual([Array(6).fill(0x0000ff), Array(6).fill(0xff0000)]);
    expect(ctl.pending.size).toBe(0);
    expect(app.stats.deltas).toBe(12);
  });

  it('the inspect tool never draws, even on a drag', async () => {
    const { canvas, tools, draw } = setup();
    tools.setTool('inspect');
    await settle();
    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    pointer(canvas, 'pointermove', { x: 440, y: 300 });
    pointer(canvas, 'pointerup', { x: 440, y: 300 });
    await vi.runAllTimersAsync();
    expect(draw).not.toHaveBeenCalled();
  });

  it('without an echo, the optimistic pixels are rolled back after the ack timeout, counted from the release', async () => {
    const { canvas, ctl } = setup({ echo: false });
    await settle();
    pointer(canvas, 'pointerdown', { x: 400, y: 300 });
    pointer(canvas, 'pointermove', { x: 412, y: 300 });
    await vi.advanceTimersByTimeAsync(20_000); // longer than the ack timeout, pointer still down
    expect(ctl.pending.size).toBe(4);
    pointer(canvas, 'pointerup', { x: 412, y: 300 });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(ctl.pending.size).toBe(4);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ctl.pending.size).toBe(0);
  });
});
