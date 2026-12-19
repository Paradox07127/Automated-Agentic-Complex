// agentic-complex-ui://app/ over one root directory, with `art/` from the UI art directory
// the web-ui component copies into its ui/art, `game-ui/` from the game UI art directory it copies into its ui/game-ui,
// `characters/<id>/head.png` and `portrait.png` from the character packages and `characters/<id>/looks/<look id>.png` from the
// look pictures (renderer/look-thumbs.ts).
import { realpathSync, type Stats } from 'node:fs';
import { type FileHandle, open, readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { ArtKind } from '../common/character.ts';
import { CSP, HOST, MIME_TYPES, SCHEME } from '../common/ui.ts';

/** Electron's NativeImage, as far as a portrait needs it. */
export interface ArtImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(o: { width: number; height: number; quality: 'best' }): { toPNG(): Buffer };
  toPNG(): Buffer;
}

export interface CharacterArt {
  /** The bytes of a character's head or portrait in her package; null for an unknown id or a missing entry. */
  bytes(id: string, kind: ArtKind): Buffer | null;
  /** The image the bytes hold (`nativeImage.createFromBuffer`). */
  image(bytes: Buffer): ArtImage;
}

export interface UiServerOptions {
  /** Maximum cached image/portrait entries in each LRU cache (defaults to 64). */
  maxCacheEntries?: number;
  /** Optional async fs overrides for tests. */
  fs?: {
    realpath?: (path: string) => Promise<string>;
    stat?: (path: string) => Promise<Stats>;
    readFile?: (path: string) => Promise<Buffer>;
    open?: (path: string) => Promise<FileHandle>;
  };
}

const PORTRAIT_MAX_PIXELS = 1024;
const DEFAULT_CACHE_MAX = 64;
const IMAGE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
/** For vite's `assets/`, whose names carry their content's hash, and fonts; the pages and other files are asked again. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
const FONTS = new Set(['ttf', 'woff', 'woff2']);

/** A request's path parts, or null when the answer is 404. */
function partsOf(url: string): string[] | null {
  let parsed: URL, decoded: string;
  try {
    parsed = new URL(url);
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (parsed.protocol !== SCHEME + ':' || parsed.hostname !== HOST || decoded.includes('\\') || decoded.includes('\0')) return null;
  const parts = decoded.split('/').filter((p) => p !== '' && p !== '.');
  return parts.length === 0 || parts.includes('..') ? null : parts;
}

interface StaticEntry { path: string; built: boolean }

/** The real path `rest` names under the real directory `base`, or null when the answer is 404. */
async function pathUnder(base: string, rest: string[], resolveReal: (path: string) => Promise<string>): Promise<string | null> {
  try {
    const file = await resolveReal(join(base, ...rest));
    return file.startsWith(base + sep) ? file : null;
  } catch {
    return null;
  }
}

/** The file under `realRoot` (`art/` under `realArt`, `game-ui/` under `realGameUi`) the parts name, `built` for the root's
 *  `assets/`, or null when the answer is 404. */
async function fileFor(realRoot: string, realArt: string | null, realGameUi: string | null, parts: string[],
  resolveReal: (path: string) => Promise<string>): Promise<StaticEntry | null> {
  if (parts[0] === 'characters') return null;
  const [base, rest] = parts[0] === 'art' && realArt !== null ? [realArt, parts.slice(1)]
    : parts[0] === 'game-ui' && realGameUi !== null ? [realGameUi, parts.slice(1)] : [realRoot, parts];
  const path = await pathUnder(base, rest, resolveReal);
  return path === null ? null : { path, built: base === realRoot && rest[0] === 'assets' };
}

/** `dir`'s real path; null without it. */
function realDir(dir: string | null): string | null {
  try {
    return dir === null ? null : realpathSync(dir);
  } catch {
    return null;
  }
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (max <= 0) return;
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export type UiServe = ((url: string) => Promise<Response>) & { invalidateCharacters?: () => void };

/** Answers requests from `root`'s files, streamed as they are on disk, `art/` from `art`'s, `game-ui/` from `gameUi`'s and
 *  `characters/` from `characters`; `root` must exist, a missing `art` or `gameUi` leaves its part to `root`. Every answer
 *  carries the CSP. */
export function uiServer(root: string, art: string | null = null, characters: CharacterArt | null = null, gameUi: string | null = null,
  looks: ((id: string, look: string) => Buffer | null) | null = null, options?: UiServerOptions): UiServe {
  const realRoot = realpathSync(root);
  // Without one the pages go without that art.
  const realArt = realDir(art), realGameUi = realDir(gameUi);
  const maxCache = options?.maxCacheEntries ?? DEFAULT_CACHE_MAX;
  const fsRealpath = options?.fs?.realpath ?? realpath;
  const fsStat = options?.fs?.stat ?? stat;
  const fsReadFile = options?.fs?.readFile ?? readFile;
  const fsOpen = options?.fs?.open ?? open;
  /** Downscaled portraits by character id, with the bytes they were made from (bounded LRU). */
  const portraits = new Map<string, { source: Buffer; png: Buffer }>();
  /** Static image responses keyed by resolved file path, validated against `(mtimeMs, size)` (bounded LRU). */
  const images = new Map<string, { mtimeMs: number; size: number; body: Uint8Array<ArrayBuffer> }>();

  /** The PNG of `characters/<id>/<kind>.png`, a portrait at most PORTRAIT_MAX_PIXELS on its
   *  longest side. */
  const characterArt = (parts: string[]): Buffer | null => {
    const [top, id, name] = parts;
    if (looks !== null && parts.length === 4 && top === 'characters' && name === 'looks' && parts[3]!.endsWith('.png')) {
      return looks(id!, parts[3]!.slice(0, -4));
    }
    const kind = name?.endsWith('.png') ? name.slice(0, -4) : null;
    if (characters === null || parts.length !== 3 || top !== 'characters' || (kind !== 'head' && kind !== 'portrait')) return null;
    const bytes = characters.bytes(id!, kind);
    if (bytes === null || kind !== 'portrait') return bytes;
    const cached = lruGet(portraits, id!);
    if (cached !== undefined && cached.source.equals(bytes)) return cached.png;
    const image = characters.image(bytes);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    const scale = PORTRAIT_MAX_PIXELS / Math.max(width, height);
    const png = scale >= 1 ? image.toPNG()
      : image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }).toPNG();
    lruSet(portraits, id!, { source: bytes, png }, maxCache);
    return png;
  };

  const missing = () =>
    new Response(null, { status: 404, headers: { 'Content-Security-Policy': CSP, 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
  const found = (mime: string, cache: string, size: number, body: BodyInit) => new Response(body, { status: 200,
    headers: { 'Content-Security-Policy': CSP, 'Content-Type': mime, 'Content-Length': String(size), 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' } });
  const serve: UiServe = async (url) => {
    const parts = partsOf(url);
    const artBytes = parts && characterArt(parts);
    if (artBytes) return found('image/png', 'no-cache', artBytes.length, new Uint8Array(artBytes));
    const entry = parts ? await fileFor(realRoot, realArt, realGameUi, parts, fsRealpath) : null;
    const ext = entry ? extname(entry.path).slice(1).toLowerCase() : '';
    const mime = MIME_TYPES[ext];
    if (!entry || !mime) return missing();
    const cacheHeader = entry.built || FONTS.has(ext) ? IMMUTABLE : 'no-cache';
    if (mime.startsWith('image/')) {
      let st;
      try {
        st = await fsStat(entry.path);
      } catch {
        images.delete(entry.path);
        return missing();
      }
      if (!st.isFile()) {
        images.delete(entry.path);
        return missing();
      }
      if (st.size <= IMAGE_CACHE_MAX_BYTES) {
        const cached = lruGet(images, entry.path);
        if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          return found(mime, cacheHeader, cached.body.byteLength, cached.body);
        }
        let raw: Buffer;
        try {
          raw = await fsReadFile(entry.path);
        } catch {
          images.delete(entry.path);
          return missing();
        }
        const body = new Uint8Array(raw);
        if (raw.length === st.size) lruSet(images, entry.path, { mtimeMs: st.mtimeMs, size: st.size, body }, maxCache);
        return found(mime, cacheHeader, body.byteLength, body);
      }
    }
    let file: FileHandle;
    try {
      file = await fsOpen(entry.path);
    } catch {
      // Gone or unreadable since it was found.
      return missing();
    }
    const st = await file.stat();
    if (!st.isFile()) {
      await file.close();
      return missing();
    }
    // The stream closes the file at its end or when the page drops the request.
    return found(mime, cacheHeader, st.size,
      Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>);
  };
  serve.invalidateCharacters = () => portraits.clear();
  return serve;
}
