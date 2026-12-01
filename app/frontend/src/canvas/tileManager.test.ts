import { describe, expect, it, vi } from 'vitest';
import {
  TILE_SIZE,
  type PixelDelta,
  type RealtimeChannel,
  type TileRaster,
  type TileSource,
} from '../contract';
import { TileManager, type TileManagerOptions, type TileSurface } from './tileManager';

class FakeSurface implements TileSurface {
  log: string[] = [];
  putRaster() {
    this.log.push('raster');
  }
  setPixel(x: number, y: number, css: string) {
    this.log.push(`set ${x},${y} ${css}`);
  }
  clearPixel(x: number, y: number) {
    this.log.push(`clear ${x},${y}`);
  }
}

interface Options {
  /** Deltas the channel delivers synchronously when a tile subscribes (the "first snapshot"). */
  backlog?: Record<string, PixelDelta[]>;
  /** The first `session/state` already arrived (cleared nothing). Default true; false tests the startup. */
  sessionKnown?: boolean;
  /** Settle, grace and cap of the manager (all 0 by default: every range applied and evicted at once). */
  tm?: TileManagerOptions;
}

function setup({ backlog = {}, sessionKnown = true, tm }: Options = {}) {
  const listeners = new Map<string, (d: PixelDelta[]) => void>();
  const since = new Map<string, number>();
  const unsub = vi.fn();
  const events: string[] = []; // order of loads and subscriptions
  const realtime: RealtimeChannel = {
    subscribeTile: (tx, ty, cb, options) => {
      const key = `${tx}:${ty}`;
      events.push(`subscribe ${key}`);
      listeners.set(key, cb);
      since.set(key, options.since);
      const initial = backlog[key];
      if (initial) cb(initial);
      return () => {
        unsub();
        listeners.delete(key);
      };
    },
    subscribeSession: () => () => {},
    subscribeUserEvents: () => () => {},
  };
  const loads: { resolve: (r: TileRaster) => void; reject: (e: Error) => void; signal: AbortSignal }[] = [];
  const source: TileSource = {
    loadTile: (tx, ty, signal) => {
      events.push(`load ${tx}:${ty}`);
      return new Promise((resolve, reject) => loads.push({ resolve, reject, signal }));
    },
  };
  const surfaces = new Map<string, FakeSurface>();
  const onChange = vi.fn();
  const mgr = new TileManager(
    source,
    realtime,
    (tx, ty) => {
      const s = new FakeSurface();
      surfaces.set(`${tx}:${ty}`, s);
      return s;
    },
    onChange,
    undefined,
    tm,
  );
  if (sessionKnown) mgr.setClearedAt(0);
  /** Resolves every pending raster load with this version (rgba = null for an empty tile). */
  const load = (version = 0, rgba: Uint8ClampedArray | null = new Uint8ClampedArray(4)) =>
    loads.splice(0).forEach((l) => l.resolve({ rgba, version }));
  return { mgr, listeners, since, unsub, surfaces, onChange, load, loads, events };
}

const delta = (x: number, y: number, color: number): PixelDelta => ({ x, y, color, author: 'u', ts: 1 });
const flush = () => new Promise((r) => setTimeout(r, 0));
const ONE_TILE = { tx0: 0, ty0: 0, tx1: 0, ty1: 0 };

describe('TileManager', () => {
  it('loads the raster first, then subscribes from the raster version', async () => {
    const { mgr, listeners, since, surfaces, load, events } = setup();
    mgr.setVisible(ONE_TILE);
    expect(events).toEqual(['load 0:0']); // nothing subscribed yet
    expect(listeners.size).toBe(0);
    expect(mgr.get(0, 0)).toBeUndefined(); // not ready yet

    load(1234);
    await flush();

    expect(events).toEqual(['load 0:0', 'subscribe 0:0']);
    expect(since.get('0:0')).toBe(1234);
    expect(surfaces.get('0:0')!.log).toEqual(['raster']);
    expect(mgr.get(0, 0)).toBeDefined();
  });

  it('subscribes an empty tile from version 0 without painting a raster', async () => {
    const { mgr, since, surfaces, load } = setup();
    mgr.setVisible(ONE_TILE);
    load(0, null);
    await flush();
    expect(since.get('0:0')).toBe(0);
    expect(surfaces.get('0:0')!.log).toEqual([]);
    expect(mgr.get(0, 0)).toBeDefined();
  });

  it('applies the first snapshot of the channel on top of the raster', async () => {
    // The channel replies synchronously inside subscribeTile: the raster must already be in place.
    const { mgr, surfaces, load } = setup({ backlog: { '0:0': [delta(3, 4, 0xff0000)] } });
    mgr.setVisible(ONE_TILE);
    load(10);
    await flush();
    expect(surfaces.get('0:0')!.log).toEqual(['raster', 'set 3,4 #ff0000']);
  });

  it('applies live deltas once ready and notifies for redraw', async () => {
    const { mgr, listeners, surfaces, load, onChange } = setup();
    mgr.setVisible({ tx0: 1, ty0: 0, tx1: 1, ty1: 0 });
    load(0, null);
    await flush();
    onChange.mockClear();
    listeners.get('1:0')!([delta(TILE_SIZE + 5, 2, 0x00ff00), delta(TILE_SIZE + 6, 2, -1)]);
    expect(surfaces.get('1:0')!.log).toEqual(['set 5,2 #00ff00', 'clear 6,2']);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('asks for a redraw when a raster arrives', async () => {
    const { mgr, load, onChange } = setup();
    mgr.setVisible(ONE_TILE);
    expect(onChange).not.toHaveBeenCalled();
    load(5);
    await flush();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('evicts and unsubscribes tiles that leave the kept range', async () => {
    const { mgr, listeners, unsub, load } = setup();
    mgr.setVisible({ tx0: 0, ty0: 0, tx1: 1, ty1: 0 });
    load(1);
    await flush();
    expect(mgr.size).toBe(2);
    mgr.setVisible({ tx0: 1, ty0: 0, tx1: 1, ty1: 0 });
    expect(mgr.size).toBe(1);
    expect(unsub).toHaveBeenCalledTimes(1);
    expect(listeners.has('0:0')).toBe(false);
  });

  it('never subscribes a tile that left the range while its raster was loading', async () => {
    const { mgr, listeners, loads, load, events } = setup();
    mgr.setVisible(ONE_TILE);
    const [pending] = loads;
    mgr.setVisible({ tx0: 5, ty0: 5, tx1: 5, ty1: 5 }); // 0:0 is evicted, 5:5 opens
    expect(pending!.signal.aborted).toBe(true);
    load(7); // the late raster of 0:0 (and the one of 5:5) resolve
    await flush();
    expect(events).not.toContain('subscribe 0:0');
    expect(listeners.has('0:0')).toBe(false);
    expect(listeners.has('5:5')).toBe(true);
  });

  it('forgets a tile whose raster failed so the next viewport change retries it', async () => {
    const { mgr, listeners, loads, events } = setup();
    mgr.setVisible(ONE_TILE);
    loads[0]!.reject(new Error('network'));
    await flush();
    expect(mgr.size).toBe(0);
    expect(listeners.size).toBe(0);
    mgr.setVisible(ONE_TILE);
    expect(events.filter((e) => e === 'load 0:0')).toHaveLength(2);
  });

  it('does not open a tile twice', () => {
    const { mgr, events } = setup();
    mgr.setVisible(ONE_TILE);
    mgr.setVisible(ONE_TILE);
    expect(mgr.size).toBe(1);
    expect(events).toEqual(['load 0:0']);
  });

  it('after a clear, drops a raster rendered before it and subscribes from the clear', async () => {
    // A CDN copy of the raster can outlive the clear: version 900 <= clearedAt 1000.
    const { mgr, since, surfaces, load } = setup();
    mgr.setClearedAt(1000);
    mgr.setVisible(ONE_TILE);
    load(900);
    await flush();
    expect(surfaces.get('0:0')!.log).toEqual([]);
    expect(since.get('0:0')).toBe(1000); // the erased pixels are still stored: never replay them
  });

  it('after a clear, keeps a raster rendered after it and subscribes from its version', async () => {
    const { mgr, since, surfaces, load } = setup();
    mgr.setClearedAt(1000);
    mgr.setVisible(ONE_TILE);
    load(1500);
    await flush();
    expect(surfaces.get('0:0')!.log).toEqual(['raster']);
    expect(since.get('0:0')).toBe(1500);
  });

  it('reloads every open tile when a newer clear arrives', async () => {
    const { mgr, listeners, since, unsub, surfaces, load, events, onChange } = setup();
    mgr.setVisible(ONE_TILE);
    load(500);
    await flush();
    const before = surfaces.get('0:0');
    onChange.mockClear();

    mgr.setClearedAt(1000);
    expect(unsub).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1); // the erased tile disappears right away
    expect(mgr.get(0, 0)).toBeUndefined();
    expect(events.filter((e) => e === 'load 0:0')).toHaveLength(2);

    load(0, null); // the tile reader now answers "empty"
    await flush();
    expect(surfaces.get('0:0')).not.toBe(before); // a fresh surface, the old pixels are gone
    expect(since.get('0:0')).toBe(1000);
    expect(listeners.has('0:0')).toBe(true);
  });

  it('opens no tile before the first session state, then opens the visible ones', async () => {
    const { mgr, events, since, load } = setup({ sessionKnown: false });
    mgr.setVisible(ONE_TILE);
    expect(events).toEqual([]); // clearedAt unknown: a tile opened now could replay erased pixels
    expect(mgr.size).toBe(0);

    mgr.setClearedAt(1000); // the state arrives: the grid was cleared once
    expect(events).toEqual(['load 0:0']);
    load(0, null); // a tile without raster
    await flush();
    expect(since.get('0:0')).toBe(1000); // never replays what the clear erased
  });

  it('opens the tiles of the latest viewport when the first state is a never-cleared grid', async () => {
    const { mgr, events } = setup({ sessionKnown: false });
    mgr.setVisible(ONE_TILE);
    mgr.setVisible({ tx0: 1, ty0: 1, tx1: 1, ty1: 1 }); // panned before the state arrived
    mgr.setClearedAt(0); // session/state does not exist: clearedAt 0, but the state is known
    expect(events).toEqual(['load 1:1']);
  });

  it('a clear leaves the tiles that are still loading alone, they use the new value on arrival', async () => {
    const { mgr, events, since, surfaces, load, loads } = setup();
    mgr.setVisible(ONE_TILE);
    const signal = loads[0].signal;
    mgr.setClearedAt(1000);
    expect(signal.aborted).toBe(false);
    expect(events.filter((e) => e === 'load 0:0')).toHaveLength(1); // not requested twice
    load(900); // rendered before the clear
    await flush();
    expect(surfaces.get('0:0')!.log).toEqual([]);
    expect(since.get('0:0')).toBe(1000);
  });

  it('a clear keeps a ready tile whose raster is already newer than it', async () => {
    const { mgr, events, load } = setup();
    mgr.setVisible(ONE_TILE);
    load(1500);
    await flush();
    mgr.setClearedAt(1000);
    expect(events.filter((e) => e === 'load 0:0')).toHaveLength(1);
    expect(mgr.get(0, 0)).toBeDefined();
  });

  it('ignores a clear that is not newer than the one it knows', async () => {
    const { mgr, events, load } = setup();
    mgr.setClearedAt(1000);
    mgr.setVisible(ONE_TILE);
    load(1500);
    await flush();
    mgr.setClearedAt(1000); // the same session/state snapshot again (pause, resume...)
    mgr.setClearedAt(0);
    expect(events.filter((e) => e === 'load 0:0')).toHaveLength(1);
  });

  it('ignores deltas that do not belong to the tile', async () => {
    const { mgr, listeners, surfaces, load } = setup();
    mgr.setVisible(ONE_TILE);
    load(0, null);
    await flush();
    listeners.get('0:0')!([delta(TILE_SIZE + 1, 0, 0xffffff)]);
    expect(surfaces.get('0:0')!.log).toEqual([]);
  });

  describe('while zooming and panning (#175)', () => {
    const range = (tx0: number, tx1: number) => ({ tx0, ty0: 0, tx1, ty1: 0 });
    const loadsOf = (events: string[]) => events.filter((e) => e.startsWith('load'));

    it('opens the first range at once, then only the range where the viewport settles', async () => {
      vi.useFakeTimers();
      try {
        const { mgr, events } = setup({ tm: { settleMs: 150 } });
        mgr.setVisible(range(0, 0));
        expect(loadsOf(events)).toEqual(['load 0:0']);
        mgr.setVisible(range(0, 3)); // steps of a zoom gesture
        mgr.setVisible(range(0, 6));
        await vi.advanceTimersByTimeAsync(149);
        expect(loadsOf(events)).toHaveLength(1);
        mgr.setVisible(range(5, 6)); // where it ends
        await vi.advanceTimersByTimeAsync(150);
        expect(loadsOf(events)).toEqual(['load 0:0', 'load 5:0', 'load 6:0']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a tile that leaves the range alive during the grace, then evicts it', async () => {
      vi.useFakeTimers();
      try {
        const { mgr, events, unsub, load } = setup({ tm: { graceMs: 15_000, maxParked: 64 } });
        mgr.setVisible(range(0, 1));
        load(1);
        await vi.advanceTimersByTimeAsync(0);
        mgr.setVisible(range(1, 1)); // 0:0 leaves
        expect(unsub).not.toHaveBeenCalled();
        mgr.setVisible(range(0, 1)); // and comes back: nothing reloaded
        expect(loadsOf(events)).toHaveLength(2);
        mgr.setVisible(range(1, 1));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(unsub).toHaveBeenCalledTimes(1);
        expect(mgr.size).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('evicts the oldest parked tiles past the cap', async () => {
      const { mgr, unsub, listeners, load } = setup({ tm: { graceMs: 15_000, maxParked: 1 } });
      mgr.setVisible(range(0, 2));
      load(1);
      await flush();
      mgr.setVisible(range(2, 2)); // 0:0 and 1:0 leave together, only one may stay parked
      expect(unsub).toHaveBeenCalledTimes(1);
      // The centre tile (1:0) opens first, so it is the oldest of the two and the one evicted.
      expect(listeners.has('1:0')).toBe(false);
      expect(listeners.has('0:0')).toBe(true);
    });

    it('opens the tiles nearest the centre of the range first', () => {
      const { mgr, events } = setup();
      mgr.setVisible(range(0, 4));
      expect(events.filter((e) => e.startsWith('load')).slice(0, 3)).toEqual(['load 2:0', 'load 1:0', 'load 3:0']);
    });

    it('a clear evicts the parked tiles instead of reloading them', async () => {
      const { mgr, events, load } = setup({ tm: { graceMs: 15_000, maxParked: 64 } });
      mgr.setVisible(range(0, 1));
      load(1);
      await flush();
      mgr.setVisible(range(1, 1)); // 0:0 parked
      mgr.setClearedAt(10);
      expect(loadsOf(events)).toEqual(['load 0:0', 'load 1:0', 'load 1:0']); // only the visible tile reloads
      expect(mgr.size).toBe(1);
    });
  });
});
