import { describe, expect, it } from 'vitest';
import { GRID_SIZE } from '../contract';
import { line, MAX_BRUSH, stamp, strokePixels } from './brush';

describe('brush', () => {
  it('line includes both ends and has no gaps', () => {
    const l = line(0, 0, 5, 2);
    expect(l[0]).toEqual({ x: 0, y: 0 });
    expect(l[l.length - 1]).toEqual({ x: 5, y: 2 });
    for (let i = 1; i < l.length; i++) {
      expect(Math.abs(l[i]!.x - l[i - 1]!.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(l[i]!.y - l[i - 1]!.y)).toBeLessThanOrEqual(1);
    }
  });

  it('line works in every direction and for a single point', () => {
    expect(line(3, 3, 3, 3)).toEqual([{ x: 3, y: 3 }]);
    expect(line(5, 5, 0, 0)).toHaveLength(6);
    expect(line(0, 4, 0, 0)).toHaveLength(5);
  });

  it('size 1 stamps exactly the pixel', () => {
    expect(stamp({ x: 10, y: 20 }, 1)).toEqual([{ x: 10, y: 20 }]);
  });

  it('stamps size*size pixels, clipped to the grid', () => {
    expect(stamp({ x: 50, y: 50 }, 5)).toHaveLength(25);
    const corner = stamp({ x: 0, y: 0 }, 5);
    expect(corner.every((p) => p.x >= 0 && p.y >= 0)).toBe(true);
    expect(corner.length).toBeLessThan(25);
    const far = stamp({ x: GRID_SIZE - 1, y: GRID_SIZE - 1 }, 4);
    expect(far.every((p) => p.x < GRID_SIZE && p.y < GRID_SIZE)).toBe(true);
  });

  it('stamps width x height pixels', () => {
    expect(stamp({ x: 50, y: 50 }, 4, 2)).toHaveLength(8);
  });

  it('a stroke yields unique pixels even when footprints overlap, the start excluded (already painted)', () => {
    const px = [...strokePixels({ x: 100, y: 100 }, { x: 110, y: 100 }, 3, 3, 0xff0000)];
    const keys = px.map((p) => `${p.x},${p.y}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(px).toHaveLength(10 * 3); // centers 101..110 with size 3 add x 101..111 to what x 99..101 covered
  });

  it('a dab without a previous point is just the footprint', () => {
    expect([...strokePixels(null, { x: 5, y: 5 }, 2, 2, 0x00ff00)]).toHaveLength(4);
    expect([...strokePixels(null, { x: 5, y: 5 }, 3, 1, 0x00ff00)]).toHaveLength(3);
  });

  it('dab then segment cover exactly the union of every footprint along the line, each pixel once', () => {
    // Pseudo-random but reproducible: many small segments, sizes and directions, some against the grid edges.
    let seed = 42;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    for (let run = 0; run < 400; run++) {
      const w = 1 + rnd(7);
      const h = 1 + rnd(7);
      const base = run % 4 === 0 ? 0 : run % 4 === 1 ? GRID_SIZE - 10 : 500;
      const from = { x: base + rnd(10), y: base + rnd(10) };
      const to = { x: base + rnd(10), y: base + rnd(10) };
      const naive = new Set<string>();
      for (const c of line(from.x, from.y, to.x, to.y)) for (const p of stamp(c, w, h)) naive.add(`${p.x},${p.y}`);
      const got = [...strokePixels(null, from, w, h, 1), ...strokePixels(from, to, w, h, 1)].map((p) => `${p.x},${p.y}`);
      expect(new Set(got).size).toBe(got.length);
      expect(new Set(got)).toEqual(naive);
    }
  });

  it('a 10 000 x 10 000 brush is lazy: reading the first pixels costs nothing, a move only its new strip', () => {
    const t0 = performance.now();
    const dab = strokePixels(null, { x: 50_000, y: 50_000 }, MAX_BRUSH, MAX_BRUSH, 1);
    for (let i = 0; i < 1000; i++) dab.next();
    expect([...strokePixels({ x: 50_000, y: 50_000 }, { x: 50_001, y: 50_000 }, MAX_BRUSH, MAX_BRUSH, 1)]).toHaveLength(MAX_BRUSH);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
