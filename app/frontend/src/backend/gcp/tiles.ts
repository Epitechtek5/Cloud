import { TILE_SIZE, type TileRaster, type TileSource } from '../../contract';
import { readPngVersion } from './pngVersion';

export interface TileDeps {
  /** RuntimeConfig.tilesBase, without trailing slash. */
  base: string;
  fetch: typeof fetch;
  /** PNG bytes -> RGBA (TILE_SIZE * TILE_SIZE * 4). Replaceable in tests (no canvas in Node). */
  decode?: (png: Blob) => Promise<Uint8ClampedArray>;
  /** How long a 404 is remembered (default 30 s). 0 disables it. */
  emptyTtlMs?: number;
  now?: () => number;
  /** Survives a reload (default: sessionStorage when available). */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

const EMPTY_KEY = 'pixelcanvas.emptyTiles';
const MAX_EMPTY = 2000;

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Alpha is 0 or 255 in our rasters, so the canvas premultiplication does not alter any color. */
async function decodePng(png: Blob): Promise<Uint8ClampedArray> {
  const bitmap = await createImageBitmap(png, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  try {
    if (bitmap.width !== TILE_SIZE || bitmap.height !== TILE_SIZE) {
      throw new Error(`Tile raster is ${bitmap.width}x${bitmap.height}, expected ${TILE_SIZE}x${TILE_SIZE}`);
    }
    const ctx = new OffscreenCanvas(TILE_SIZE, TILE_SIZE).getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('No 2d canvas available to decode a tile');
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
  } finally {
    bitmap.close();
  }
}

/**
 * `GET {base}/{tx}/{ty}.png` (docs/frontend-contract.md section 2): a 256x256 PNG served from the
 * private bucket by the load balancer, with its version (the time of the newest pixel it contains)
 * inside the PNG. A 404 means "nothing painted here since the last clear": the real-time channel then
 * supplies every pixel (from `max(0, clearedAt)`, see TileManager).
 */
export function createTileSource(d: TileDeps): TileSource {
  const decode = d.decode ?? decodePng;
  const ttl = d.emptyTtlMs ?? 30_000;
  const now = d.now ?? Date.now;
  const storage = d.storage === undefined ? defaultStorage() : d.storage;
  // Tiles that answered 404 (key -> time). Asking again at each pan/zoom or reload only fills the console with
  // 404s: nearly the whole grid is empty. Safe to skip for a short while: an empty tile is subscribed from
  // `clearedAt`, so any pixel painted meanwhile still arrives through the real-time channel.
  const empty = new Map<string, number>();
  try {
    const saved = JSON.parse(storage?.getItem(EMPTY_KEY) ?? '{}') as Record<string, unknown>;
    for (const [k, t] of Object.entries(saved)) if (typeof t === 'number') empty.set(k, t);
  } catch {
    /* no storage or corrupt: start empty */
  }
  const persist = () => {
    try {
      storage?.setItem(EMPTY_KEY, JSON.stringify(Object.fromEntries(empty)));
    } catch {
      /* quota or private mode: in-memory only */
    }
  };
  return {
    async loadTile(tx, ty, signal): Promise<TileRaster> {
      const key = `${tx}/${ty}`;
      const seen = empty.get(key);
      if (ttl > 0 && seen !== undefined && now() - seen < ttl) return { rgba: null, version: 0 };
      const res = await d.fetch(`${d.base}/${tx}/${ty}.png`, { signal });
      if (res.status === 404) {
        if (ttl > 0) {
          const t = now();
          for (const [k, at] of empty) if (t - at >= ttl) empty.delete(k);
          if (empty.size >= MAX_EMPTY) empty.delete(empty.keys().next().value as string);
          empty.set(key, t);
          persist();
        }
        return { rgba: null, version: 0 };
      }
      empty.delete(key);
      if (!res.ok) throw new Error(`Tile ${tx},${ty} failed (HTTP ${res.status})`);
      // A CDN with a single-page fallback answers a missing route with index.html and a 200: refuse it
      // instead of showing an empty tile that would then be subscribed from the wrong version.
      if (!(res.headers.get('Content-Type') ?? '').toLowerCase().startsWith('image/png')) {
        throw new Error(`Tile ${tx},${ty} is not a PNG (is the tile service deployed?)`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      let version: number;
      try {
        version = readPngVersion(bytes);
      } catch (e) {
        throw new Error(`Tile ${tx},${ty}: ${(e as Error).message}`, { cause: e });
      }
      return { rgba: await decode(new Blob([bytes], { type: 'image/png' })), version };
    },
  };
}
