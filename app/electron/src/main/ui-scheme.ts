// agentic-complex-ui://app/ over one root directory, with `art/` from the UI art directory
// the web-ui component copies into its ui/art, `characters/<id>/head.png` and `portrait.png` from the character packages, and
// `rooms/<id>/cards/2d/` and `rooms/<id>/shop/icons/` from the bundled room packages.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import type { ArtKind } from '../common/character.ts';
import { CSP, HOST, MIME_TYPES, SCHEME } from '../common/ui.ts';

export interface UiResponse { status: number; headers: Record<string, string>; body: Buffer }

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

interface StaticEntry { path: string; mtimeMs: number; size: number }

/** The file `rest` names under the real directory `base`, or null when the answer is 404. */
function fileUnder(base: string, rest: string[]): StaticEntry | null {
  try {
    const file = realpathSync(join(base, ...rest));
    if (!file.startsWith(base + sep)) return null;
    const st = statSync(file);
    return st.isFile() ? { path: file, mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

/** The file under `realRoot` (`art/` under `realArt`) the parts name, or null when the answer is 404. */
function fileFor(realRoot: string, realArt: string | null, parts: string[]): StaticEntry | null {
  if (parts[0] === 'characters' || parts[0] === 'rooms') return null;
  const [base, rest] = parts[0] === 'art' && realArt !== null ? [realArt, parts.slice(1)] : [realRoot, parts];
  return fileUnder(base, rest);
}

/** The directory of the bundled room package `id`, or null (renderer/studio.ts bundledRoom). */
export type RoomDir = (id: string) => string | null;

/** The package directories a page loads PNGs from: the 2D card art (cards.json `face2d`) and the shop's icons
 *  (shop/catalogue.json). */
const ROOM_ART = new Set(['cards/2d', 'shop/icons']);

/** `rooms/<id>/cards/2d/<name>.png` or `rooms/<id>/shop/icons/<name>.png` of room `id`'s package, the parts of a package a page
 *  loads; null when the answer is 404. */
function roomFile(rooms: RoomDir | null, parts: string[]): StaticEntry | null {
  const [top, id, area, flat, name] = parts;
  if (rooms === null || parts.length !== 5 || top !== 'rooms' || !ROOM_ART.has(`${area}/${flat}`) || !name!.endsWith('.png')) return null;
  const dir = rooms(id!);
  if (dir === null) return null;
  try {
    return fileUnder(realpathSync(join(dir, area!, flat!)), [name!]);
  } catch {
    return null;
  }
}

export type UiServe = ((url: string) => UiResponse) & { invalidateCharacters?: () => void };

/** Answers requests from `root`'s files, `art/` from `art`'s, `characters/` from `characters` and `rooms/` from `rooms`; `root`
 *  must exist, a missing `art` leaves `art/` to `root`. Every answer carries the CSP. */
export function uiServer(root: string, art: string | null = null, characters: CharacterArt | null = null, rooms: RoomDir | null = null): UiServe {
  const realRoot = realpathSync(root);
  let realArt: string | null = null;
  try {
    if (art !== null) realArt = realpathSync(art);
  } catch { /* no art: the pages go without it */ }
  /** Downscaled portraits by character id, with the bytes they were made from. */
  const portraits = new Map<string, { source: Buffer; png: Buffer }>();

  /** The PNG of `characters/<id>/<kind>.png`, a portrait at most PORTRAIT_MAX_PIXELS on its
   *  longest side. */
  const characterArt = (parts: string[]): Buffer | null => {
    const [top, id, name] = parts;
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

  const missing = (): UiResponse =>
    ({ status: 404, headers: { 'Content-Security-Policy': CSP, 'Content-Type': 'text/plain; charset=utf-8' }, body: Buffer.alloc(0) });
  const staticCache = new Map<string, { mtimeMs: number; size: number; body: Buffer }>();
  const serve: UiServe = (url): UiResponse => {
    const parts = partsOf(url);
    const found = parts && characterArt(parts);
    const entry = !found && parts ? roomFile(rooms, parts) ?? fileFor(realRoot, realArt, parts) : null;
    const mime = found ? 'image/png' : entry && MIME_TYPES[extname(entry.path).slice(1).toLowerCase()];
    if (!mime || (!found && !entry)) return missing();
    let body: Buffer;
    if (found) {
      body = found;
    } else {
      const cached = staticCache.get(entry!.path);
      if (cached && cached.mtimeMs === entry!.mtimeMs && cached.size === entry!.size) {
        body = cached.body;
      } else {
        try {
          body = readFileSync(entry!.path);
        } catch {
          // Gone or unreadable since it was found.
          return missing();
        }
        staticCache.set(entry!.path, { mtimeMs: entry!.mtimeMs, size: entry!.size, body });
      }
    }
    return { status: 200, headers: { 'Content-Security-Policy': CSP, 'Content-Type': mime, 'Content-Length': String(body.length) }, body };
  };
  serve.invalidateCharacters = () => portraits.clear();
  return serve;
}
