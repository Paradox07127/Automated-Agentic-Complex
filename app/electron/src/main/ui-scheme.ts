// agentic-complex-ui://app/ over one root directory, with `art/` from the UI art directory
// the web-ui component copies into its ui/art, `game-ui/` from the game UI art directory it copies into its ui/game-ui,
// `characters/<id>/<kind>` (ART_TYPES: `head.png`, `card.webp` and so on) from the character packages and `characters/<id>/looks/<look id>.png` from the
// look pictures (renderer/look-thumbs.ts), and `user-avatar/` from the copy of the user's own avatar (ops/settings.ts).
import { existsSync, realpathSync } from 'node:fs';
import { type FileHandle, open, readFile, realpath } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { ART_TYPES, type ArtKind, type PictureName } from '../common/character.ts';
import { CSP, HOST, MIME_TYPES, SCHEME } from '../common/ui.ts';

/** For vite's `assets/`, whose names carry their content's hash, and fonts; the pages and other files are asked again. */
const IMMUTABLE = 'public, max-age=31536000, immutable';
const FONTS = new Set(['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2']);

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

/** `dir`'s real path; null without it: the pages then go without that art. */
function realDir(dir: string | null): string | null {
  try {
    return dir === null ? null : realpathSync(dir);
  } catch {
    return null;
  }
}

const SECURITY = { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' };
const missing = () => new Response(null, { status: 404, headers: { ...SECURITY, 'Content-Type': 'text/plain; charset=utf-8' } });
const found = (mime: string, cache: string, size: number, body: BodyInit) =>
  new Response(body, { headers: { ...SECURITY, 'Content-Type': mime, 'Content-Length': String(size), 'Cache-Control': cache } });

export interface UiServe {
  (url: string): Promise<Response>;
  /** A page's HTML with the attribute its CSS draws the game's art under: `data-kit` with `game-ui/`. */
  mark(html: string): string;
}

/** Answers requests from `root`'s files, `art/` from `art`'s, `game-ui/` from `gameUi`'s;
 *  `characters` and `looks` give a character's picture and the PNG of one of her looks, null for none. `root` must exist, a
 *  missing `art` or `gameUi` leaves its part to `root`. `dance-lyrics/` has the ASS files and the fonts in `danceFiles`, a folder the first dance makes, `user-avatar/` the pictures in `avatars`, which the first one makes. Every answer carries the CSP; a page is marked. */
export function uiServer(root: string, art: string | null = null, characters: ((id: string, name: PictureName) => Promise<Buffer | null>) | null = null,
  gameUi: string | null = null, looks: ((id: string, look: string) => Buffer | null) | null = null, danceFiles: string | null = null, avatars: string | null = null): UiServe {
  const realRoot = realpathSync(root), bases: Record<string, string | null> = { art: realDir(art), 'game-ui': realDir(gameUi) };
  const marks = bases['game-ui'] !== null || existsSync(join(realRoot, 'game-ui')) ? '<html data-kit=""' : '<html';
  const mark = (html: string) => html.replace('<html', marks);

  const characterPicture = async (parts: string[]): Promise<Buffer | null> => {
    const [, id, name, look] = parts;
    if (parts.length === 4 && name === 'stickers') return look!.endsWith('.webp') ? characters?.(id!, `stickers/${look!.slice(0, -5)}`) ?? null : null;
    if (parts.length === 4) return name === 'looks' && look!.endsWith('.png') ? looks?.(id!, look!.slice(0, -4)) ?? null : null;
    const kind = parts.length === 3 && (Object.keys(ART_TYPES) as ArtKind[]).find((k) => name === `${k}.${ART_TYPES[k]}`);
    return kind ? characters?.(id!, kind) ?? null : null;
  };

  const serve = async (url: string) => {
    const parts = partsOf(url);
    if (parts === null) return missing();
    if (parts[0] === 'characters') {
      const picture = await characterPicture(parts);
      return picture === null ? missing() : found(MIME_TYPES[extname(parts.at(-1)!).slice(1)]!, 'no-cache', picture.length, picture as Uint8Array<ArrayBuffer>);
    }
    const words = parts[0] === 'dance-lyrics', avatar = parts[0] === 'user-avatar';
    const own = words ? realDir(danceFiles) : avatar ? realDir(avatars) : Object.hasOwn(bases, parts[0]!) ? bases[parts[0]!]! : null;
    let path: string, file: FileHandle;
    try {
      path = await realpath(own === null ? join(realRoot, ...parts) : join(own, ...parts.slice(1)));
      if (!path.startsWith((own ?? realRoot) + sep)) return missing();
    } catch {
      return missing();
    }
    const ext = extname(path).slice(1).toLowerCase(), mime = MIME_TYPES[ext];
    if (!mime || (avatar && (own === null || ext !== 'webp')) || (words && (own === null || !(ext === 'ass' || FONTS.has(ext))))) return missing();
    const cache = (own === null && parts[0] === 'assets') || FONTS.has(ext) ? IMMUTABLE : 'no-cache';
    try {
      // A window loads many small scripts and styles together. Read each once without a stream per file.
      if (mime.startsWith('text/')) {
        const body = ext === 'html' ? Buffer.from(mark(await readFile(path, 'utf8'))) : await readFile(path);
        return found(mime, ext === 'html' ? 'no-cache' : cache, body.length, body);
      }
      file = await open(path);
    } catch {
      // Gone or unreadable since it was found.
      return missing();
    }
    const st = await file.stat().catch(() => null);
    if (!st?.isFile()) {
      await file.close();
      return missing();
    }
    // The stream closes the file at its end or when the page drops the request.
    return found(mime, cache, st.size, Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>);
  };
  return Object.assign(serve, { mark });
}
