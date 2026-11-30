// /get from the tile rasters (#68): the painted pixels of a square region of
// the grid, with the same contract as `readRegion` of lib/canvas.js (which
// reads at most `MAX_REGION_READS` pixel documents) but from `raster + new
// pixels` (current.js). A tile that was painted a lot costs one PNG and a few new
// documents. A tile without a raster (painted before the renderer was deployed,
// or rendered late) falls back to reading its pixels, so the reads are bounded
// like `readRegion`: each tile gets an equal share of `MAX_REGION_READS`, and the
// region is `truncated` when a tile reaches it.
import { MAX_REGION_READS } from "../lib/canvas.js";
import { tilesOfRect } from "../lib/grid.js";
import { mapLimit } from "./bucket.js";
import { currentTile } from "./current.js";
import { colorAt, parseTile, pixelOffset, TILE_SIZE } from "./raster.js";

/**
 * @param {object} deps
 * @param {{ read: Function }} deps.bucket  src/tiles/bucket.js
 * @param {Function} deps.readPixels  current.js `readTilePixels`, bound to Firestore
 * @param {number} [deps.concurrency]
 * @param {number} [deps.maxReads]  pixel documents one region may read in all (default MAX_REGION_READS)
 * @returns {(region: { x0: number, y0: number, size: number, clearedAt?: number }) => Promise<{ pixels: Array<{ x: number, y: number, c: number }>, truncated: boolean }>}
 */
export function createRasterRegionReader({ bucket, readPixels, concurrency = 9, maxReads = MAX_REGION_READS }) {
  return async function readRegion({ x0, y0, size, clearedAt = 0 }) {
    const tiles = tilesOfRect(x0, y0, size, size).map(parseTile);
    const limit = Math.max(1, Math.floor(maxReads / tiles.length));
    let truncated = false;
    // The query keeps only `t > max(version, clearedAt)`, so every document read is visible: reaching
    // the limit means the tile has more new pixels than its share.
    const read = async (query) => {
      const pixels = await readPixels(query);
      if (pixels.length >= limit) truncated = true;
      return pixels;
    };

    const perTile = await mapLimit(tiles, concurrency, async ({ tx, ty }) => {
      const { rgba } = await currentTile({ bucket, readPixels: read, tx, ty, clearedAt, limit });
      return regionPixels(rgba, tx, ty, { x0, y0, size });
    });
    return { pixels: perTile.flat(), truncated };
  };
}

/** Painted pixels of one tile raster that fall inside the region, as grid coordinates. */
export function regionPixels(rgba, tx, ty, { x0, y0, size }) {
  const fromX = Math.max(x0, tx * TILE_SIZE);
  const toX = Math.min(x0 + size, (tx + 1) * TILE_SIZE);
  const fromY = Math.max(y0, ty * TILE_SIZE);
  const toY = Math.min(y0 + size, (ty + 1) * TILE_SIZE);
  const pixels = [];
  for (let y = fromY; y < toY; y++)
    for (let x = fromX; x < toX; x++) {
      const c = colorAt(rgba, pixelOffset(x, y));
      if (c >= 0) pixels.push({ x, y, c });
    }
  return pixels;
}
