import { beforeEach, describe, expect, it, vi } from 'vitest';

// The SDK is replaced by a recorder: each onSnapshot call is one listener, with the filters of its query.
interface Listener {
  filters: Array<{ field: string; op: string; value: unknown }>;
  limit: number;
  next: (snap: unknown) => void;
  stop: ReturnType<typeof vi.fn>;
}
const listeners: Listener[] = [];

class FakeTimestamp {
  constructor(readonly ms: number) {}
  static fromMillis(ms: number) {
    return new FakeTimestamp(ms);
  }
  isEqual(o: FakeTimestamp) {
    return o.ms === this.ms;
  }
  toMillis() {
    return this.ms;
  }
}

vi.mock('firebase/firestore', () => ({
  Timestamp: FakeTimestamp,
  collection: () => ({}),
  doc: () => ({}),
  where: (field: string, op: string, value: unknown) => ({ kind: 'where', field, op, value }),
  orderBy: () => ({ kind: 'orderBy' }),
  limit: (n: number) => ({ kind: 'limit', n }),
  query: (_c: unknown, ...parts: Array<{ kind: string; field?: string; op?: string; value?: unknown; n?: number }>) => ({
    filters: parts.filter((p) => p.kind === 'where').map(({ field, op, value }) => ({ field, op, value })),
    limit: parts.find((p) => p.kind === 'limit')?.n,
  }),
  onSnapshot: (q: { filters: Listener['filters']; limit: number }, next: Listener['next']) => {
    const stop = vi.fn();
    listeners.push({ ...q, next, stop });
    return stop;
  },
}));

const { createFirestoreStore, TILE_QUERY_LIMIT } = await import('./firestoreStore');

/** A snapshot of `n` pixel documents with times from `t0` (one per ms), all "added". */
function snapshot(n: number, t0: number, lastT = t0 + n - 1) {
  const docs = Array.from({ length: n }, (_, i) => {
    const t = new FakeTimestamp(i === n - 1 ? lastT : t0 + i);
    const d = { x: i, y: 0, t };
    return { data: () => d, get: (f: string) => (d as Record<string, unknown>)[f] };
  });
  return { size: n, docs, docChanges: () => docs.map((doc) => ({ type: 'added', doc })) };
}

const tFilter = (l: Listener) => l.filters.find((f) => f.field === 't')!;

beforeEach(() => {
  listeners.length = 0;
});

describe('watchTile', () => {
  it('queries with a limit Firestore accepts (at most 10 000)', () => {
    createFirestoreStore({} as never).watchTile('1_2', 500, vi.fn(), vi.fn());
    expect(TILE_QUERY_LIMIT).toBeLessThanOrEqual(10_000);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]!.limit).toBe(TILE_QUERY_LIMIT);
    expect(listeners[0]!.filters).toEqual([
      { field: 'tile', op: '==', value: '1_2' },
      { field: 't', op: '>', value: new FakeTimestamp(500) },
    ]);
  });

  it('keeps a single listener while the result is not full', () => {
    const onDocs = vi.fn();
    createFirestoreStore({} as never).watchTile('0_0', 0, onDocs, vi.fn());
    listeners[0]!.next(snapshot(3, 10));
    expect(onDocs).toHaveBeenCalledOnce();
    expect(onDocs.mock.calls[0]![0]).toHaveLength(3);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]!.stop).not.toHaveBeenCalled();
  });

  it('pages a full result: delivers it, then listens again from the newest t, inclusive', () => {
    const onDocs = vi.fn();
    createFirestoreStore({} as never).watchTile('0_0', 0, onDocs, vi.fn());
    listeners[0]!.next(snapshot(TILE_QUERY_LIMIT, 1));
    expect(onDocs.mock.calls[0]![0]).toHaveLength(TILE_QUERY_LIMIT);
    expect(listeners[0]!.stop).toHaveBeenCalledOnce();
    expect(listeners).toHaveLength(2);
    expect(tFilter(listeners[1]!)).toEqual({ field: 't', op: '>=', value: new FakeTimestamp(TILE_QUERY_LIMIT) });
  });

  it('a full page within one millisecond moves past it instead of looping', () => {
    createFirestoreStore({} as never).watchTile('0_0', 0, vi.fn(), vi.fn());
    listeners[0]!.next(snapshot(TILE_QUERY_LIMIT, 1, 7)); // newest t = 7
    expect(tFilter(listeners[1]!)).toEqual({ field: 't', op: '>=', value: new FakeTimestamp(7) });
    listeners[1]!.next(snapshot(TILE_QUERY_LIMIT, 7, 7)); // the whole page is t = 7
    expect(tFilter(listeners[2]!)).toEqual({ field: 't', op: '>', value: new FakeTimestamp(7) });
  });

  it('unsubscribe stops the current page, and a snapshot already in flight delivers nothing', () => {
    const onDocs = vi.fn();
    const stop = createFirestoreStore({} as never).watchTile('0_0', 0, onDocs, vi.fn());
    listeners[0]!.next(snapshot(TILE_QUERY_LIMIT, 1));
    stop();
    expect(listeners[1]!.stop).toHaveBeenCalledOnce();
    listeners[1]!.next(snapshot(TILE_QUERY_LIMIT, 1));
    listeners[0]!.next(snapshot(2, 1)); // the replaced page too
    expect(onDocs).toHaveBeenCalledOnce();
    expect(listeners).toHaveLength(2);
  });
});
