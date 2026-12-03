import { TILE_SIZE, type PixelDelta, type RealtimeChannel, type TileSource, type Unsubscribe } from '../contract';
import { rgbToCss, tileKey, tileOfPixel, type TileRange } from './geometry';

/** Where a tile's pixels are drawn. Abstracted so the logic is testable without a DOM. */
export interface TileSurface {
  putRaster(rgba: Uint8ClampedArray): void;
  setPixel(localX: number, localY: number, css: string): void;
  clearPixel(localX: number, localY: number): void;
}

export type SurfaceFactory = (tx: number, ty: number) => TileSurface;

export interface TileManagerOptions {
  /**
   * Apply a new range only once the viewport has been still for this long (trailing, one timeout). A zoom gesture
   * moves the range on every event: without it, each tile crossed on the way is opened then evicted at once.
   * 0 = apply every range at once (the first one always is).
   */
  settleMs?: number;
  /** A tile leaving the range stays alive (listener kept) this long before it is evicted. 0 = evict at once. */
  graceMs?: number;
  /** At most this many such parked tiles: past it, the oldest are evicted first. */
  maxParked?: number;
}

interface Entry<S> {
  tx: number;
  ty: number;
  surface: S;
  ready: boolean;
  /** The `since` its listener was opened with (meaningful once `ready`). */
  since: number;
  abort: AbortController;
  unsubscribe: Unsubscribe;
}

/**
 * Keeps exactly the tiles around the viewport alive. A tile is subscribed to the
 * real-time channel (right after its raster is loaded) for as long as it is cached, so a
 * cached tile is never stale: leaving the (margin-extended) viewport drops both the raster
 * and the subscription.
 */
export class TileManager<S extends TileSurface = TileSurface> {
  private entries = new Map<string, Entry<S>>();
  /** `SessionState.clearedAt`: nothing painted up to that time may be shown. */
  private clearedAt = 0;
  /**
   * False until the first `session/state` snapshot: before it `clearedAt` is unknown, so a tile opened now
   * could replay (and bill) pixels an /admin clear erased. `setVisible` only records the range meanwhile.
   */
  private sessionKnown = false;
  private wanted: TileRange | null = null;
  /** Tiles out of the range but kept alive, with the time they left it (insertion order = oldest first). */
  private parked = new Map<string, number>();
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private sweepTimer: ReturnType<typeof setTimeout> | undefined;
  private settleMs: number;
  private graceMs: number;
  private maxParked: number;
  /** Total deltas applied since start (debug overlay). */
  deltaCount = 0;

  constructor(
    private source: TileSource,
    private realtime: RealtimeChannel,
    private createSurface: (tx: number, ty: number) => S,
    private onChange: () => void,
    private onDelta?: (d: PixelDelta) => void,
    opts: TileManagerOptions = {},
  ) {
    this.settleMs = opts.settleMs ?? 0;
    this.graceMs = opts.graceMs ?? 0;
    this.maxParked = opts.maxParked ?? 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get loadingCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (!e.ready) n++;
    return n;
  }

  get(tx: number, ty: number): S | undefined {
    const e = this.entries.get(tileKey(tx, ty));
    return e?.ready ? e.surface : undefined;
  }

  /** Call whenever the viewport changes. `keep` already includes the prefetch margin. */
  setVisible(keep: TileRange): void {
    this.wanted = keep;
    if (!this.sessionKnown) return;
    // The first range is applied at once (nothing on screen yet); later ones once the viewport is still.
    if (this.settleMs > 0 && this.entries.size > 0) {
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => {
        this.settleTimer = undefined;
        if (this.wanted) this.applyRange(this.wanted);
      }, this.settleMs);
      return;
    }
    this.applyRange(keep);
  }

  private applyRange(keep: TileRange): void {
    const now = Date.now();
    for (const [key, e] of this.entries) {
      const inside = e.tx >= keep.tx0 && e.tx <= keep.tx1 && e.ty >= keep.ty0 && e.ty <= keep.ty1;
      if (inside) this.parked.delete(key);
      else if (this.graceMs <= 0) this.evict(key, e);
      else if (!this.parked.has(key)) this.parked.set(key, now);
    }
    // Centre first: the tiles the user is looking at are requested before the prefetch margin.
    const cx = (keep.tx0 + keep.tx1) / 2;
    const cy = (keep.ty0 + keep.ty1) / 2;
    const missing: Array<[number, number]> = [];
    for (let ty = keep.ty0; ty <= keep.ty1; ty++) {
      for (let tx = keep.tx0; tx <= keep.tx1; tx++) {
        if (!this.entries.has(tileKey(tx, ty))) missing.push([tx, ty]);
      }
    }
    missing.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
    for (const [tx, ty] of missing) this.open(tx, ty);
    this.sweep();
  }

  /** Evicts the parked tiles past their grace or over the cap, then schedules the next expiry (one timeout). */
  private sweep(): void {
    clearTimeout(this.sweepTimer);
    this.sweepTimer = undefined;
    const now = Date.now();
    for (const [key, since] of this.parked) {
      if (now - since < this.graceMs && this.parked.size <= this.maxParked) break; // oldest first: the rest is younger
      const e = this.entries.get(key);
      if (e) this.evict(key, e);
      else this.parked.delete(key);
    }
    const oldest = this.parked.values().next();
    if (!oldest.done) {
      this.sweepTimer = setTimeout(() => this.sweep(), Math.max(0, oldest.value + this.graceMs - now));
    }
  }

  /**
   * Call with every `SessionState.clearedAt`. The first call (even with 0, when `session/state` does not exist
   * yet) opens the tiles `setVisible` recorded. A later, newer clear reloads the open tiles it makes stale:
   * their raster and the pixels they show are erased, and the new subscription starts after the clear. Tiles
   * still loading are left alone, their `.then` reads the new value when the raster arrives.
   */
  setClearedAt(clearedAt: number): void {
    if (!this.sessionKnown) {
      this.sessionKnown = true;
      this.clearedAt = clearedAt;
      if (this.wanted) this.setVisible(this.wanted);
      return;
    }
    if (clearedAt <= this.clearedAt) return;
    this.clearedAt = clearedAt;
    // Copy first: `open` adds to the map, which a live iteration would visit again, endlessly.
    let reloaded = false;
    for (const [key, e] of [...this.entries]) {
      if (this.parked.has(key)) {
        this.evict(key, e); // out of view: reloading it would be wasted, it reopens fresh if it comes back
        continue;
      }
      if (!e.ready || e.since > clearedAt) continue;
      this.evict(key, e);
      this.open(e.tx, e.ty);
      reloaded = true;
    }
    if (reloaded) this.onChange(); // the erased tiles disappear right away
  }

  dispose(): void {
    clearTimeout(this.settleTimer);
    clearTimeout(this.sweepTimer);
    for (const [key, e] of this.entries) this.evict(key, e);
  }

  private open(tx: number, ty: number): void {
    const key = tileKey(tx, ty);
    const entry: Entry<S> = {
      tx,
      ty,
      surface: this.createSurface(tx, ty),
      ready: false,
      since: 0,
      abort: new AbortController(),
      unsubscribe: () => {},
    };
    this.entries.set(key, entry);

    // Raster first, subscription second. The raster carries a version (the time of its newest
    // pixel); subscribing "since" that version makes the channel deliver exactly what the raster
    // misses, then live changes. Nothing is lost between the two and nothing has to be buffered.
    // After an /admin clear, the pixels older than the clear are still stored: start after the clear,
    // and drop a raster rendered before it (a CDN copy can outlive the clear by its max-age).
    this.source
      .loadTile(tx, ty, entry.abort.signal)
      .then((raster) => {
        if (this.entries.get(key) !== entry) return; // evicted meanwhile: do not subscribe
        const stale = this.clearedAt > 0 && raster.version <= this.clearedAt;
        if (raster.rgba && !stale) entry.surface.putRaster(raster.rgba);
        entry.ready = true;
        entry.since = Math.max(raster.version, this.clearedAt);
        entry.unsubscribe = this.realtime.subscribeTile(tx, ty, (deltas) => this.apply(entry, deltas), {
          since: entry.since,
        });
        this.onChange(); // the raster itself is now visible
      })
      .catch(() => {
        // Network failure: forget the tile so the next viewport change retries it.
        if (this.entries.get(key) === entry) this.evict(key, entry);
      });
  }

  private apply(entry: Entry<S>, deltas: PixelDelta[]): void {
    for (const d of deltas) {
      if (tileOfPixel(d.x) !== entry.tx || tileOfPixel(d.y) !== entry.ty) continue;
      const lx = d.x - entry.tx * TILE_SIZE;
      const ly = d.y - entry.ty * TILE_SIZE;
      // A negative color means "cleared" (admin /clear).
      if (d.color < 0) entry.surface.clearPixel(lx, ly);
      else entry.surface.setPixel(lx, ly, rgbToCss(d.color));
      this.onDelta?.(d);
    }
    this.deltaCount += deltas.length;
    if (deltas.length > 0) this.onChange();
  }

  private evict(key: string, e: Entry<S>): void {
    e.abort.abort();
    e.unsubscribe();
    this.entries.delete(key);
    this.parked.delete(key);
  }
}
