import {
  MAX_DRAW_BATCH,
  type Api,
  type DrawPixel,
  type PixelDelta,
  type RealtimeChannel,
  type Rgb,
  type SessionState,
  type Unsubscribe,
  type UserEvent,
} from '../contract';
import { inGrid } from '../canvas/geometry';

export interface PendingPixel {
  x: number;
  y: number;
  color: Rgb;
  /** Set when the pixel is sent; undefined while still queued. */
  batchId?: string;
}

export interface Quota {
  remaining: number;
  limit: number;
  /** Epoch ms when the server's window ends and the quota is full again; absent when it is already full. */
  resetAt?: number;
}

export type Notice = { level: 'info' | 'error'; text: string };

export interface DrawOptions {
  /** Drop an optimistic pixel if neither an echo nor a rejection came back. */
  ackTimeoutMs?: number;
  newBatchId?: () => string;
}

/** At most one notice of a kind in this window: a stroke calls paint() on every pointer move. */
const NOTICE_THROTTLE_MS = 3000;
/**
 * At most one batch every this many ms. The batches of one user all update its quota document in the draw worker's
 * transaction: sent together they conflict and Firestore aborts them (#165), even within the quota.
 */
export const BATCH_INTERVAL_MS = 250;

const key = (x: number, y: number): string => `${x},${y}`;

/**
 * Pixels shown but not confirmed while the quota is still unknown (first stroke of a user): the largest limit
 * `/admin ratelimit` can set. A large brush yields far more, and they would all be kept in memory and drawn.
 */
export const MAX_UNKNOWN_QUOTA_PIXELS = 100_000;

/**
 * Sends pixels through the authenticated gateway pipeline in batches and keeps an
 * optimistic layer on screen until the server state comes back through the real-time
 * channel. The server stays authoritative: rejected or lost pixels are rolled back.
 */
export class DrawController {
  readonly pending = new Map<string, PendingPixel>();
  paused = false;
  /** The last quota the server announced (users/{uid}): it does not count the pixels still on their way. */
  private server: Quota | null = null;

  private queue = new Map<string, PendingPixel>();
  /** Batches cut by flush(), sent one every BATCH_INTERVAL_MS by pump(). */
  private outbox: PendingPixel[][] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSentAt = -Infinity;
  /** A batch went out while the quota was unknown: the next one waits for the server's answer (quota or rejection). */
  private probing = false;
  private lastNotice = new Map<string, number>();
  private unsubscribers: Unsubscribe[] = [];
  private ackTimeoutMs: number;
  private newBatchId: () => string;

  constructor(
    private api: Api,
    realtime: RealtimeChannel,
    private hooks: { onChange(): void; onNotice(n: Notice): void },
    opts: DrawOptions = {},
  ) {
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 15_000;
    this.newBatchId = opts.newBatchId ?? (() => crypto.randomUUID());
    this.unsubscribers.push(
      realtime.subscribeSession((s) => this.onSession(s)),
      realtime.subscribeUserEvents((e) => this.onUserEvent(e)),
    );
  }

  /**
   * Quota left as the user sees it: the server's figure minus every pixel shown but not confirmed yet (queued, or
   * sent and waiting for its echo). The server's figure alone lags behind the batches in flight, and each of its
   * updates would make the counter jump back up; subtracting a whole stroke once at its release instead made it
   * drop to 0 then climb again. A pixel the server already counted but whose echo has not arrived yet is counted
   * twice for a moment: the counter errs on the low side, never lets the user believe in pixels they do not have.
   */
  get quota(): Quota | null {
    if (!this.server) return null;
    return { ...this.server, remaining: Math.max(0, this.server.remaining - this.pending.size) };
  }

  /**
   * Optimistically paints pixels and queues them. Nothing is sent until flush(): the canvas calls it when the stroke
   * ends (pointer released or cancelled), so a whole stroke goes out at once instead of a request every few ms.
   */
  paint(pixels: Iterable<DrawPixel>): void {
    if (this.paused) {
      this.throttledNotice('paused', 'Drawing is paused by an admin.');
      return;
    }
    let added = false;
    let overQuota = false;
    for (const p of pixels) {
      if (!inGrid(p.x, p.y) || !Number.isInteger(p.color) || p.color < 0 || p.color > 0xffffff) continue;
      const k = key(p.x, p.y);
      const cur = this.pending.get(k);
      if (cur && cur.color === p.color && cur.batchId === undefined) continue; // already queued
      // Within the known quota only (a recolor of a pixel already shown costs nothing more), so that the
      // stroke never shows pixels that flush() would drop a moment later.
      // Stop reading there: a large brush yields up to 100 million pixels, never generated past the quota.
      if (!cur && this.pending.size >= (this.server?.remaining ?? MAX_UNKNOWN_QUOTA_PIXELS)) {
        overQuota = true;
        break;
      }
      const entry: PendingPixel = { x: p.x, y: p.y, color: p.color };
      this.pending.set(k, entry);
      this.queue.set(k, entry);
      added = true;
    }
    if (overQuota) this.throttledNotice('rate_limited', this.rateLimitText());
    if (added) this.hooks.onChange();
  }

  /**
   * Sends everything queued (called when a stroke ends, and after a single-pixel paint), within the known quota. Pixels past it are
   * dropped at once instead of being sent to be rejected: each rejected batch would still cross the gateway,
   * the queue and the worker, and a burst of them from one user makes the worker's quota transactions conflict.
   * The local count is a guess until the server's next quota event, which replaces it; the server still rejects
   * anything over the limit, so this only saves requests and never grants more.
   */
  flush(): void {
    let queued = [...this.queue.values()];
    this.queue.clear();
    // The quota may have dropped during the stroke (pixels drawn from another tab or by /draw): keep what fits.
    const excess = this.server ? this.pending.size - this.server.remaining : 0;
    if (excess > 0) {
      const keep = Math.max(0, queued.length - excess);
      for (const p of queued.slice(keep)) {
        if (this.pending.get(key(p.x, p.y)) === p) this.pending.delete(key(p.x, p.y));
      }
      queued = queued.slice(0, keep);
      this.throttledNotice('rate_limited', this.rateLimitText());
      this.hooks.onChange();
    }
    for (let i = 0; i < queued.length; i += MAX_DRAW_BATCH) {
      this.outbox.push(queued.slice(i, i + MAX_DRAW_BATCH));
    }
    this.pump();
  }

  /**
   * Sends the next batch of the outbox, then schedules the following one (a single timeout, not polling). While the
   * quota is unknown (first stroke of a user whose quota document does not exist yet), one batch goes out and the
   * rest waits for the server's answer, so that a first long stroke is not sent whole to be rejected.
   */
  private pump(): void {
    if (this.pumpTimer !== undefined || this.outbox.length === 0) return;
    if (this.server === null && this.probing) return; // woken up by onUserEvent
    const wait = this.lastSentAt + BATCH_INTERVAL_MS - Date.now();
    if (wait > 0) {
      this.pumpTimer = setTimeout(() => {
        this.pumpTimer = undefined;
        this.pump();
      }, wait);
      return;
    }
    // Skip pixels repainted since (a newer entry replaced them): only the last colour is worth sending.
    const batch = this.outbox.shift()!.filter((p) => this.pending.get(key(p.x, p.y)) === p);
    if (batch.length > 0) {
      if (this.server === null) this.probing = true;
      this.lastSentAt = Date.now();
      this.send(batch);
    }
    this.pump();
  }

  /** Drops the pixels not sent yet, queued by the current stroke or waiting in the outbox (pause): their optimistic pixels go with them. */
  private dropUnsent(): void {
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    let removed = false;
    const queued = [...this.queue.values()];
    this.queue.clear();
    for (const batch of [queued, ...this.outbox.splice(0)]) {
      for (const p of batch) {
        if (this.pending.get(key(p.x, p.y)) === p) {
          this.pending.delete(key(p.x, p.y));
          removed = true;
        }
      }
    }
    if (removed) this.hooks.onChange();
  }

  /**
   * Called for every delta applied to a tile. Only the echo of what we sent clears the optimistic pixel: a delta
   * with another colour is an older state of that pixel (the echo of a previous stroke, the first snapshot of a tile
   * that just opened) or someone else's pixel, and must not make us forget ours. A pixel not sent yet is never
   * cleared, it is the latest thing the user painted and still has to go out. A sent pixel whose echo never
   * comes in that colour (another user overwrote it in the same snapshot) is settled by its rejection or the ack
   * timeout.
   */
  onDelta(d: PixelDelta): void {
    const k = key(d.x, d.y);
    const p = this.pending.get(k);
    if (!p || p.batchId === undefined || p.color !== d.color) return;
    this.pending.delete(k);
    this.hooks.onChange();
  }

  dispose(): void {
    clearTimeout(this.pumpTimer);
    this.unsubscribers.forEach((u) => u());
  }

  private send(entries: PendingPixel[]): void {
    const batchId = this.newBatchId();
    for (const e of entries) e.batchId = batchId;
    this.api
      .draw(
        entries.map(({ x, y, color }) => ({ x, y, color })),
        batchId,
      )
      .catch(() => {
        this.rollback(batchId);
        this.release();
        this.hooks.onNotice({ level: 'error', text: 'Could not send pixels. Check your connection.' });
      });
    setTimeout(() => {
      this.rollback(batchId);
      this.release(); // no answer at all: do not hold the rest forever
    }, this.ackTimeoutMs);
  }

  /** The server answered (or never will): the batches held while the quota was unknown may go. */
  private release(): void {
    if (!this.probing) return;
    this.probing = false;
    this.pump();
  }

  /** Removes the optimistic pixels still waiting on `batchId` (newer repaints are kept). */
  private rollback(batchId: string): void {
    let removed = false;
    for (const [k, p] of this.pending) {
      if (p.batchId === batchId) {
        this.pending.delete(k);
        removed = true;
      }
    }
    if (removed) this.hooks.onChange();
  }

  private onSession(s: SessionState): void {
    if (s.paused === this.paused) return;
    this.paused = s.paused;
    if (s.paused) this.dropUnsent(); // the worker would reject them all
    this.hooks.onNotice({ level: 'info', text: s.paused ? 'Drawing paused by an admin.' : 'Drawing resumed.' });
    this.hooks.onChange();
  }

  private onUserEvent(e: UserEvent): void {
    if (e.type === 'quota') {
      this.server = { remaining: e.remaining, limit: e.limit, ...(e.resetAt === undefined ? {} : { resetAt: e.resetAt }) };
      this.hooks.onChange();
      this.release();
      return;
    }
    this.rollback(e.batchId);
    this.release();
    const n = e.pixels.length;
    if (e.reason === 'rate_limited') this.throttledNotice('rate_limited', this.rateLimitText());
    else if (e.reason === 'paused') this.throttledNotice('paused', 'Drawing is paused: pixels not drawn.');
    else this.hooks.onNotice({ level: 'error', text: `${n} invalid pixel${n > 1 ? 's' : ''} rejected.` });
  }

  private rateLimitText(): string {
    if (!this.server) return 'Rate limit reached: the rest of the stroke was not drawn.';
    const wait = this.server.resetAt === undefined ? 0 : Math.ceil((this.server.resetAt - Date.now()) / 1000);
    const refill = wait > 0 ? `, full again in ${wait} s` : '';
    return `Rate limit reached (${this.server.limit} pixels per minute${refill}): the rest of the stroke was not drawn.`;
  }

  /** One notice per `kind` every NOTICE_THROTTLE_MS. */
  private throttledNotice(kind: string, text: string): void {
    const now = Date.now();
    if (now - (this.lastNotice.get(kind) ?? -Infinity) <= NOTICE_THROTTLE_MS) return;
    this.lastNotice.set(kind, now);
    this.hooks.onNotice({ level: 'error', text });
  }
}
