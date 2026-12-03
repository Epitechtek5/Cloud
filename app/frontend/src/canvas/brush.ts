import { GRID_SIZE, type DrawPixel, type Rgb } from '../contract';

export const MIN_BRUSH = 1;
/** Width and height each: a 10 000 x 10 000 brush covers far more than any quota, so its pixels are generated lazily. */
export const MAX_BRUSH = 10_000;

export interface Point {
  x: number;
  y: number;
}

/** Every grid pixel on the segment (x0,y0)-(x1,y1), both ends included (Bresenham). */
export function line(x0: number, y0: number, x1: number, y1: number): Point[] {
  const out: Point[] = [];
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  let x = x0;
  let y = y0;
  for (;;) {
    out.push({ x, y });
    if (x === x1 && y === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
  return out;
}

/** Top-left corner of the size-long side "centered" on a pixel (exact pixel when size is 1). */
export const brushOrigin = (c: number, size: number): number => c - Math.floor(size / 2);

/** Half-open rectangle [x0, x1) x [y0, y1) of grid pixels. */
interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Footprint of a width x height brush centered on `c`, clipped to the grid (possibly empty). */
function footprint(c: Point, width: number, height: number): Rect {
  const x0 = brushOrigin(c.x, width);
  const y0 = brushOrigin(c.y, height);
  return {
    x0: Math.max(0, x0),
    y0: Math.max(0, y0),
    x1: Math.min(GRID_SIZE, x0 + width),
    y1: Math.min(GRID_SIZE, y0 + height),
  };
}

/** Pixels of `r` that are not in `skip` (row by row). */
function* difference(r: Rect, skip: Rect | null): Generator<Point> {
  for (let y = r.y0; y < r.y1; y++) {
    const rowSkipped = skip !== null && y >= skip.y0 && y < skip.y1;
    if (!rowSkipped) {
      for (let x = r.x0; x < r.x1; x++) yield { x, y };
      continue;
    }
    for (let x = r.x0; x < Math.min(r.x1, skip.x0); x++) yield { x, y };
    for (let x = Math.max(r.x0, skip.x1); x < r.x1; x++) yield { x, y };
  }
}

/** Pixels covered by a width x height brush centered on `center`, clipped to the grid. */
export function stamp(center: Point, width: number, height = width): Point[] {
  return [...difference(footprint(center, width, height), null)];
}

/**
 * Brush stroke from `from` (excluded: the previous call painted it) to `to`, or a single dab when `from` is null.
 * Lazy, because a large brush covers far more pixels than any quota: the caller stops reading once it has enough.
 *
 * Each step of the line only adds what the footprint did not cover at the previous step. Along a Bresenham line the
 * centers move monotonically on each axis, so these strips never overlap one another nor an earlier footprint of the
 * same segment: every pixel comes once, and a move costs the strip it uncovers, not width x height.
 */
export function* strokePixels(from: Point | null, to: Point, width: number, height: number, color: Rgb): Generator<DrawPixel> {
  if (!from) {
    for (const p of difference(footprint(to, width, height), null)) yield { x: p.x, y: p.y, color };
    return;
  }
  let prev = footprint(from, width, height);
  for (const c of line(from.x, from.y, to.x, to.y).slice(1)) {
    const cur = footprint(c, width, height);
    for (const p of difference(cur, prev)) yield { x: p.x, y: p.y, color };
    prev = cur;
  }
}
