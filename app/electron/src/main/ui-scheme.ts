// agentic-complex-ui://app/ over one root directory, with `art/` from the UI art directory
// the web-ui component copies into its ui/art, `game-ui/` from the game UI art directory it copies into its ui/game-ui,
// `characters/<id>/head.png` and `portrait.png` from the character packages and `characters/<id>/looks/<look id>.png` from the
// look pictures (renderer/look-thumbs.ts).
import { realpathSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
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

const PORTRAIT_MAX_PIXELS = 1024;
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
function pathUnder(base: string, rest: string[]): string | null {
  try {
    const file = realpathSync(join(base, ...rest));
    return file.startsWith(base + sep) ? file : null;
  } catch {
    return null;
  }
}

/** The file under `realRoot` (`art/` under `realArt`, `game-ui/` under `realGameUi`) the parts name, `built` for the root's
 *  `assets/`, or null when the answer is 404. */
function fileFor(realRoot: string, realArt: string | null, realGameUi: string | null, parts: string[]): StaticEntry | null {
  if (parts[0] === 'characters') return null;
  const [base, rest] = parts[0] === 'art' && realArt !== null ? [realArt, parts.slice(1)]
    : parts[0] === 'game-ui' && realGameUi !== null ? [realGameUi, parts.slice(1)] : [realRoot, parts];
  const path = pathUnder(base, rest);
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

export type UiServe = ((url: string) => Promise<Response>) & { invalidateCharacters?: () => void };

/** Answers requests from `root`'s files, streamed as they are on disk, `art/` from `art`'s, `game-ui/` from `gameUi`'s and
 *  `characters/` from `characters`; `root` must exist, a missing `art` or `gameUi` leaves its part to `root`. Every answer
 *  carries the CSP. */
export function uiServer(root: string, art: string | null = null, characters: CharacterArt | null = null, gameUi: string | null = null,
  looks: ((id: string, look: string) => Buffer | null) | null = null): UiServe {
  const realRoot = realpathSync(root);
  // Without one the pages go without that art.
  const realArt = realDir(art), realGameUi = realDir(gameUi);
  /** Downscaled portraits by character id, with the bytes they were made from. */
  const portraits = new Map<string, { source: Buffer; png: Buffer }>();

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
    const cached = portraits.get(id!);
    if (cached !== undefined && cached.source.equals(bytes)) return cached.png;
    const image = characters.image(bytes);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    const scale = PORTRAIT_MAX_PIXELS / Math.max(width, height);
    const png = scale >= 1 ? image.toPNG()
      : image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }).toPNG();
    portraits.set(id!, { source: bytes, png });
    return png;
  };

  const missing = () =>
    new Response(null, { status: 404, headers: { 'Content-Security-Policy': CSP, 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
  const found = (mime: string, cache: string, size: number, body: BodyInit) => new Response(body, { status: 200,
    headers: { 'Content-Security-Policy': CSP, 'Content-Type': mime, 'Content-Length': String(size), 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' } });
  const serve: UiServe = async (url) => {
    const parts = partsOf(url);
    const art = parts && characterArt(parts);
    if (art) return found('image/png', 'no-cache', art.length, new Uint8Array(art));
    const entry = parts ? fileFor(realRoot, realArt, realGameUi, parts) : null;
    const ext = entry ? extname(entry.path).slice(1).toLowerCase() : '';
    const mime = MIME_TYPES[ext];
    if (!entry || !mime) return missing();
    let file: FileHandle;
    try {
      file = await open(entry.path);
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
    return found(mime, entry.built || FONTS.has(ext) ? IMMUTABLE : 'no-cache', st.size,
      Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>);
  };
  serve.invalidateCharacters = () => portraits.clear();
  return serve;
}
