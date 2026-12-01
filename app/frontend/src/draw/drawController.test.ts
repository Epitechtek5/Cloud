import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DRAW_BATCH, type Api, type DrawPixel, type RealtimeChannel, type SessionState, type UserEvent } from '../contract';
import { MAX_BRUSH, strokePixels } from '../canvas/brush';
import { BATCH_INTERVAL_MS, DrawController, MAX_UNKNOWN_QUOTA_PIXELS, type Notice } from './drawController';

function setup(drawImpl?: Api['draw']) {
  let session: (s: SessionState) => void = () => {};
  let user: (e: UserEvent) => void = () => {};
  const realtime: RealtimeChannel = {
    subscribeTile: () => () => {},
    subscribeSession: (cb) => ((session = cb), () => {}),
    subscribeUserEvents: (cb) => ((user = cb), () => {}),
  };
  const draw = vi.fn(drawImpl ?? (async () => {}));
  const api: Api = { draw, pixelInfo: async () => null };
  const notices: Notice[] = [];
  const onChange = vi.fn();
  let n = 0;
  const ctl = new DrawController(api, realtime, { onChange, onNotice: (x) => notices.push(x) }, { newBatchId: () => `b${++n}` });
  return { ctl, draw, notices, onChange, emitSession: (s: SessionState) => session(s), emitUser: (e: UserEvent) => user(e) };
}
const px = (x: number, y = 0, color = 0xff0000): DrawPixel => ({ x, y, color });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('DrawController', () => {
  it('paints optimistically and sends nothing until the stroke ends, then the whole stroke in one request', () => {
    const { ctl, draw } = setup();
    ctl.paint([px(1), px(2)]);
    ctl.paint([px(3)]);
    expect(ctl.pending.size).toBe(3);
    vi.advanceTimersByTime(60_000); // a long stroke: no timer sends it while the pointer is down
    expect(draw).not.toHaveBeenCalled();
    expect(ctl.pending.size).toBe(3); // and nothing expires before it is sent
    ctl.flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw.mock.calls[0]![0]).toHaveLength(3);
    expect(draw.mock.calls[0]![1]).toBe('b1');
  });

  it('splits large strokes into batches of at most MAX_DRAW_BATCH, sent one every BATCH_INTERVAL_MS', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 10_000, limit: 10_000 });
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH * 2 + 10 }, (_, i) => px(i)));
    ctl.flush();
    expect(draw).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BATCH_INTERVAL_MS - 1);
    expect(draw).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(draw).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(BATCH_INTERVAL_MS);
    expect(draw).toHaveBeenCalledTimes(3);
    expect(draw.mock.calls.map((c) => c[0].length)).toEqual([MAX_DRAW_BATCH, MAX_DRAW_BATCH, 10]);
    expect(new Set(draw.mock.calls.map((c) => c[1])).size).toBe(3); // distinct idempotency keys
  });

  it('the last color wins for a pixel painted twice before sending', () => {
    const { ctl, draw } = setup();
    ctl.paint([px(5, 5, 0xff0000)]);
    ctl.paint([px(5, 5, 0x00ff00)]);
    ctl.flush();
    expect(draw.mock.calls[0]![0]).toEqual([{ x: 5, y: 5, color: 0x00ff00 }]);
  });

  it('ignores invalid pixels', () => {
    const { ctl } = setup();
    ctl.paint([px(-1), px(0, 1e9), px(0, 0, 0x1000000), px(0, 0, 1.5)]);
    expect(ctl.pending.size).toBe(0);
  });

  it('removes the optimistic pixel when the real-time echo arrives', () => {
    const { ctl } = setup();
    ctl.paint([px(7, 7)]);
    ctl.flush();
    ctl.onDelta({ x: 7, y: 7, color: 0xff0000, author: 'me', ts: 1 });
    expect(ctl.pending.size).toBe(0);
  });

  it('a delta never drops a pixel not sent yet: the echo of a previous stroke arriving mid-stroke', () => {
    const { ctl, draw } = setup();
    ctl.paint([px(1, 1, 0x0000ff)]); // stroke 1
    ctl.flush();
    ctl.paint([px(1, 1, 0xff0000)]); // stroke 2 over it, pointer still down
    ctl.onDelta({ x: 1, y: 1, color: 0x0000ff, author: 'me', ts: 1 }); // stroke 1's echo
    expect(ctl.pending.get('1,1')?.color).toBe(0xff0000);
    ctl.flush();
    vi.runAllTimers();
    expect(draw.mock.calls.map((c) => c[0])).toEqual([[px(1, 1, 0x0000ff)], [px(1, 1, 0xff0000)]]);
  });

  it('a delta never drops a pixel waiting in the outbox (a tile opening while a long stroke goes out)', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 10_000, limit: 10_000 });
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH + 1 }, (_, i) => px(i)));
    ctl.flush(); // first batch sent, the last pixel waits BATCH_INTERVAL_MS
    ctl.onDelta({ x: MAX_DRAW_BATCH, y: 0, color: 0x123456, author: 'someone', ts: 1 }); // older pixel in a first snapshot
    vi.advanceTimersByTime(BATCH_INTERVAL_MS);
    expect(draw.mock.calls.map((c) => c[0].length)).toEqual([MAX_DRAW_BATCH, 1]);
  });

  it('a sent pixel stays until its own echo: a delta in another colour is an older state, not the answer', () => {
    const { ctl } = setup();
    ctl.paint([px(7, 7, 0xff0000)]);
    ctl.flush();
    ctl.onDelta({ x: 7, y: 7, color: 0x00ff00, author: 'someone', ts: 1 });
    expect(ctl.pending.size).toBe(1);
    ctl.onDelta({ x: 7, y: 7, color: 0xff0000, author: 'me', ts: 2 });
    expect(ctl.pending.size).toBe(0);
  });

  it('rolls back a rejected batch and tells the user', () => {
    const { ctl, notices, emitUser } = setup();
    ctl.paint([px(1), px(2)]);
    ctl.flush();
    emitUser({ type: 'rejected', reason: 'rate_limited', batchId: 'b1', pixels: [px(1), px(2)] });
    expect(ctl.pending.size).toBe(0);
    expect(notices.at(-1)?.text).toMatch(/Rate limit reached/);
  });

  it('a rejection of an old batch keeps a newer repaint of the same pixel', () => {
    const { ctl, emitUser } = setup();
    ctl.paint([px(1, 1, 0xff0000)]);
    ctl.flush(); // b1
    ctl.paint([px(1, 1, 0x0000ff)]); // repaint, not sent yet
    emitUser({ type: 'rejected', reason: 'rate_limited', batchId: 'b1', pixels: [px(1, 1)] });
    expect(ctl.pending.get('1,1')?.color).toBe(0x0000ff);
  });

  it('rolls back when the request itself fails', async () => {
    const { ctl, notices } = setup(async () => {
      throw new Error('network');
    });
    ctl.paint([px(1)]);
    ctl.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.pending.size).toBe(0);
    expect(notices.at(-1)?.text).toMatch(/Could not send/);
  });

  it('drops optimistic pixels that never get an answer', () => {
    const { ctl } = setup();
    ctl.paint([px(1)]);
    ctl.flush();
    vi.advanceTimersByTime(15_000);
    expect(ctl.pending.size).toBe(0);
  });

  it('refuses to paint while paused and recovers on resume', () => {
    const { ctl, draw, notices, emitSession } = setup();
    emitSession({ paused: true, clearedAt: 0 });
    ctl.paint([px(1)]);
    ctl.flush();
    expect(ctl.pending.size).toBe(0);
    expect(draw).not.toHaveBeenCalled();
    expect(notices.some((n) => /paused/i.test(n.text))).toBe(true);
    emitSession({ paused: false, clearedAt: 0 });
    ctl.paint([px(1)]);
    expect(ctl.pending.size).toBe(1);
  });

  it('does not flood notices while a stroke is painted during a pause', () => {
    const { ctl, notices, emitSession } = setup();
    emitSession({ paused: true, clearedAt: 0 });
    notices.length = 0;
    for (let i = 0; i < 20; i++) ctl.paint([px(i)]);
    expect(notices).toHaveLength(1);
    vi.advanceTimersByTime(3001);
    ctl.paint([px(1)]);
    expect(notices).toHaveLength(2);
  });

  it('tracks the quota sent by the server', () => {
    const { ctl, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 12, limit: 20 });
    expect(ctl.quota).toEqual({ remaining: 12, limit: 20 });
  });

  it('only paints and sends what the known quota allows, then counts it down', () => {
    const { ctl, draw, notices, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 5, limit: 20 });
    ctl.paint(Array.from({ length: 300 }, (_, i) => px(i)));
    expect(ctl.pending.size).toBe(5);
    ctl.flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw.mock.calls[0]![0]).toHaveLength(5);
    expect(ctl.quota).toEqual({ remaining: 0, limit: 20 });
    expect(notices.filter((n) => /Rate limit reached/.test(n.text))).toHaveLength(1);
  });

  it('the counter follows the pixels shown: no drop to 0 then jump back up while the batches are on their way', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 100_000, limit: 100_000 });
    const stroke = Array.from({ length: 4 * MAX_DRAW_BATCH }, (_, i) => px(i % 1000, Math.floor(i / 1000)));
    ctl.paint(stroke);
    expect(ctl.quota!.remaining).toBe(100_000 - stroke.length); // counted while drawing, not at the release
    ctl.flush();
    expect(ctl.quota!.remaining).toBe(100_000 - stroke.length);
    vi.advanceTimersByTime(BATCH_INTERVAL_MS * 4);
    const seen: number[] = [];
    for (const [i, call] of draw.mock.calls.entries()) {
      // The server counts one batch more (its users/{uid} update), then its echo comes back.
      emitUser({ type: 'quota', remaining: 100_000 - (i + 1) * MAX_DRAW_BATCH, limit: 100_000 });
      seen.push(ctl.quota!.remaining);
      for (const p of call[0]) ctl.onDelta({ ...p, author: 'me', ts: i });
      seen.push(ctl.quota!.remaining);
    }
    expect(Math.max(...seen)).toBe(100_000 - stroke.length); // never above what is really left
    expect(ctl.quota!.remaining).toBe(100_000 - stroke.length);
  });

  it('carries the end of the window, and says it when the limit is reached', () => {
    const { ctl, notices, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 0, limit: 20, resetAt: Date.now() + 12_000 });
    expect(ctl.quota).toEqual({ remaining: 0, limit: 20, resetAt: Date.now() + 12_000 });
    ctl.paint([px(1)]);
    expect(notices.at(-1)?.text).toMatch(/full again in 12 s/);
  });

  it('a 10 000 x 10 000 dab paints exactly the quota, quickly, and a further move costs nothing', () => {
    const { ctl, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 100_000, limit: 100_000 });
    const t0 = performance.now();
    ctl.paint(strokePixels(null, { x: 50_000, y: 50_000 }, MAX_BRUSH, MAX_BRUSH, 0xff0000));
    expect(ctl.pending.size).toBe(100_000);
    ctl.paint(strokePixels({ x: 50_000, y: 50_000 }, { x: 50_100, y: 50_100 }, MAX_BRUSH, MAX_BRUSH, 0xff0000));
    expect(ctl.pending.size).toBe(100_000);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it('with no quota known, a huge dab stops at the largest possible limit', () => {
    const { ctl } = setup();
    ctl.paint(strokePixels(null, { x: 50_000, y: 50_000 }, MAX_BRUSH, MAX_BRUSH, 0xff0000));
    expect(ctl.pending.size).toBe(MAX_UNKNOWN_QUOTA_PIXELS);
  });

  it('a recolor of a queued pixel does not cost quota', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 1, limit: 20 });
    ctl.paint([px(1, 1, 0xff0000)]);
    ctl.paint([px(1, 1, 0x00ff00)]);
    ctl.flush();
    expect(draw.mock.calls[0]![0]).toEqual([{ x: 1, y: 1, color: 0x00ff00 }]);
  });

  it('sends nothing once the quota is spent, and draws again when it refills', () => {
    const { ctl, draw, notices, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 0, limit: 20 });
    for (let i = 0; i < 50; i++) ctl.paint([px(i)]);
    ctl.flush();
    expect(ctl.pending.size).toBe(0);
    expect(draw).not.toHaveBeenCalled();
    expect(notices).toHaveLength(1); // one notice for the whole stroke
    emitUser({ type: 'quota', remaining: 20, limit: 20 }); // end of the window
    ctl.paint([px(1)]);
    ctl.flush();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('drops queued pixels past a quota that dropped before the flush', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 20, limit: 20 });
    ctl.paint(Array.from({ length: 10 }, (_, i) => px(i)));
    emitUser({ type: 'quota', remaining: 3, limit: 20 }); // pixels drawn from another tab or by /draw
    ctl.flush();
    expect(draw.mock.calls[0]![0]).toHaveLength(3);
    expect(ctl.pending.size).toBe(3);
  });

  it('with no quota known, sends one batch and holds the rest until the server answers', () => {
    const { ctl, draw, emitUser } = setup();
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH * 3 }, (_, i) => px(i)));
    ctl.flush();
    vi.advanceTimersByTime(5_000);
    expect(draw).toHaveBeenCalledTimes(1); // the rest waits for the first answer
    emitUser({ type: 'quota', remaining: 2 * MAX_DRAW_BATCH, limit: 10_000 });
    expect(draw).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(BATCH_INTERVAL_MS);
    expect(draw).toHaveBeenCalledTimes(3);
  });

  it('with no quota known, a batch without any answer releases the rest after the ack timeout', () => {
    const { ctl, draw } = setup();
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH * 2 }, (_, i) => px(i)));
    ctl.flush();
    vi.advanceTimersByTime(15_000);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('drops the pixels of a stroke in progress when drawing is paused', () => {
    const { ctl, draw, emitSession } = setup();
    ctl.paint([px(1), px(2)]);
    emitSession({ paused: true, clearedAt: 0 });
    expect(ctl.pending.size).toBe(0);
    emitSession({ paused: false, clearedAt: 0 });
    ctl.flush(); // the stroke ends after the resume: nothing left to send
    vi.runAllTimers();
    expect(draw).not.toHaveBeenCalled();
  });

  it('drops the batches not sent yet when drawing is paused', () => {
    const { ctl, draw, emitUser, emitSession } = setup();
    emitUser({ type: 'quota', remaining: 10_000, limit: 10_000 });
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH * 3 }, (_, i) => px(i)));
    ctl.flush();
    emitSession({ paused: true, clearedAt: 0 });
    vi.advanceTimersByTime(BATCH_INTERVAL_MS * 4);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(ctl.pending.size).toBe(MAX_DRAW_BATCH); // only the batch already sent waits for its answer
  });

  it('does not send a pixel repainted before its batch went out', () => {
    const { ctl, draw, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 10_000, limit: 10_000 });
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH + 1 }, (_, i) => px(i))); // last pixel waits in the outbox
    ctl.flush();
    ctl.paint([px(MAX_DRAW_BATCH, 0, 0x00ff00)]); // repainted while waiting
    ctl.flush();
    vi.advanceTimersByTime(BATCH_INTERVAL_MS * 3);
    const sent = draw.mock.calls.flatMap((c) => c[0]).filter((p) => p.x === MAX_DRAW_BATCH);
    expect(sent).toEqual([{ x: MAX_DRAW_BATCH, y: 0, color: 0x00ff00 }]);
  });

  it('a first stroke that fits in one batch goes out whole while the quota is unknown', () => {
    const { ctl, draw } = setup();
    ctl.paint(Array.from({ length: 30 }, (_, i) => px(i)));
    ctl.flush();
    expect(draw.mock.calls[0]![0]).toHaveLength(30);
  });

  it('shows one rate limit notice for a burst of rejections', () => {
    const { ctl, notices, emitUser } = setup();
    emitUser({ type: 'quota', remaining: 10_000, limit: 10_000 }); // stale: the server will reject them all
    ctl.paint(Array.from({ length: MAX_DRAW_BATCH * 4 }, (_, i) => px(i)));
    ctl.flush();
    vi.advanceTimersByTime(BATCH_INTERVAL_MS * 3);
    for (let b = 1; b <= 4; b++) emitUser({ type: 'rejected', reason: 'rate_limited', batchId: `b${b}`, pixels: [px(b)] });
    expect(ctl.pending.size).toBe(0); // every batch rolled back
    expect(notices).toHaveLength(1);
    vi.advanceTimersByTime(3001);
    emitUser({ type: 'rejected', reason: 'rate_limited', batchId: 'b9', pixels: [px(9)] });
    expect(notices).toHaveLength(2);
  });
});
