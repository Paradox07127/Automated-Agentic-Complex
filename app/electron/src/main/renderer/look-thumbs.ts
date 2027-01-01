// The wardrobe's picture of each look of the character on the desktop, as the look comes: drawn by the renderer apart from
// what the desktop shows (C3 `capture_looks`), kept by character, package, look list and picture effects, and served as `characters/<id>/looks/<look id>.png`.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { Backoff } from '../../common/agentd.ts';
import type { PictureEffects } from '../../common/camera-model.ts';
import { PushSource } from '../../common/push.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import type { HostLink } from './link.ts';

/** The pixels of a picture: twice the wardrobe's 138×128 cell. */
const LOOK_THUMB_SIZE = { width: 276, height: 256 } as const;

type ThumbsLink = Pick<HostLink, 'connected' | 'hidden' | 'currentCharacter' | 'captureLooks'>;

/** A character's looks as the list gives them, with the package and overlay directory they are drawn from. */
interface LookSource {
  /** Whose looks they are: drawn while she is on the desktop. */
  of: string;
  /** The id of the package: hers, or the model's she wears as a look. */
  character: string;
  /** The package file, an absolute path; another version is another file. */
  package: string;
  overlay: string | null;
  looks: { id: string; kind?: string }[];
}

interface LookThumbsOptions {
  dir: string;
  link: ThumbsLink;
  /** The user's picture effects now. */
  effects(): PictureEffects;
  log(line: string): void;
}

/** C3's limit of `capture_looks`. */
const LOOKS_AT_ONCE = 32;
const DIR_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
/** A look id that stays one path part of the address. */
const addressable = (id: string) => !/[/\\\0]/.test(id) && id !== '.' && id !== '..';

export class LookThumbs {
  /** `{character}` once new pictures of her are on disk (`character.onLooks`). */
  readonly events = new PushSource('looks', { replay: false });
  /** The directory of each character's pictures at the looks it was last listed with. */
  private readonly current = new Map<string, string>();
  /** The directory the renderer writes into now. */
  private drawing: string | null = null;
  /** Directories the renderer refused to draw, or whose drawing failed for a passing cause Backoff.crashLimit times in a
   *  row: not asked again while the app runs. */
  private readonly failed = new Set<string>();
  /** Directories whose last drawing timed out, found the renderer busy or lost the link: those failures in a row, and the
   *  time (ms) before which they are not asked again, Backoff.delay after the last. */
  private readonly retries = new Map<string, { count: number; at: number }>();

  private readonly o: LookThumbsOptions;

  constructor(o: LookThumbsOptions) {
    this.o = o;
  }

  /** The addresses of `s`'s pictures on disk, by look id, with the stamp in the query: an open page does not ask again for an address it has. Asks the renderer for the others in the background when it shows her. */
  urls(s: LookSource): Record<string, string> {
    if (!DIR_NAME.test(s.character)) return {};
    const root = join(this.o.dir, s.character), stamp = this.stamp(s), dir = join(root, stamp);
    if (this.current.get(s.character) !== dir) {
      this.current.set(s.character, dir);
      this.dropOthers(root, dir);
    }
    const out: Record<string, string> = {}, missing: { id: string; file: string }[] = [];
    for (const { id } of s.looks) {
      if (!addressable(id)) continue;
      const file = join(dir, `${hash(id)}.png`);
      if (statSync(file, { throwIfNoEntry: false })?.isFile() === true) out[id] = `${SCHEME}://${HOST}/characters/${s.character}/looks/${encodeURIComponent(id)}.png?${stamp}`;
      else missing.push({ id, file });
    }
    if (missing.length > 0) this.draw(s, dir, missing);
    return out;
  }

  /** The PNG of `characters/<character>/looks/<look>.png`; null when it is not drawn for her current looks. */
  bytes(character: string, look: string): Buffer | null {
    const dir = this.current.get(character);
    if (dir === undefined || !addressable(look)) return null;
    try {
      return readFileSync(join(dir, `${hash(look)}.png`));
    } catch {
      return null;
    }
  }

  /** The package file, its size and time, each look with the time of its import report, which a new import of it changes, and the picture effects. */
  private stamp(s: LookSource): string {
    const st = statSync(s.package, { throwIfNoEntry: false });
    const looks = s.looks.map((l) => [l.id, l.kind ?? '', s.overlay === null ? 0
      : statSync(join(s.overlay, 'provenance', `outfit-${l.id}.json`), { throwIfNoEntry: false })?.mtimeMs ?? 0]);
    return hash(JSON.stringify([s.package, st?.size ?? 0, st?.mtimeMs ?? 0, looks, this.o.effects()]));
  }

  /** Pictures of her other versions, look lists and effects go; those being drawn go when their drawing ends. */
  private dropOthers(root: string, keep: string): void {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const dir of names.map((name) => join(root, name))) if (dir !== keep && dir !== this.drawing) this.drop(dir);
  }

  /** A folder that stays, as another program holds one of its files, goes with a later change. */
  private drop(dir: string): void {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      this.o.log(`look thumbs: old pictures stay: ${errorText(e)}`);
    }
  }

  /** One request at a time, only while the renderer shows her, is linked and she is not hidden. */
  private draw(s: LookSource, dir: string, looks: { id: string; file: string }[]): void {
    const link = this.o.link;
    if (this.drawing !== null || this.failed.has(dir) || Date.now() < (this.retries.get(dir)?.at ?? 0) || !link.connected || link.hidden || link.currentCharacter !== s.of) return;
    const asked = looks.slice(0, LOOKS_AT_ONCE);
    /** The page is to read again: for new pictures, or for a request it could not make meanwhile. */
    let again = false;
    this.drawing = dir;
    (async () => {
      mkdirSync(dir, { recursive: true });
      return link.captureLooks({ package: s.package, overlay: s.overlay, character: s.character, effects: this.o.effects(), ...LOOK_THUMB_SIZE, looks: asked });
    })().then((written) => {
      this.o.log(`look thumbs ${s.character}: ${written.length} of ${asked.length} drawn`);
      this.retries.delete(dir);
      again = written.length > 0;
    }, (e: unknown) => {
      const { code, message } = e as { code?: unknown; message?: unknown };
      this.o.log(`look thumbs ${s.character}: not drawn (${String(code)}${message !== code ? ` ${String(message)}` : ''})`);
      // `failed` is the renderer's ack refusing this package and looks, or the link lost (link.ts `disconnected`), which passes.
      if (code === 'failed' && message !== 'disconnected') return void this.failed.add(dir);
      const count = (this.retries.get(dir)?.count ?? 0) + 1;
      if (count < Backoff.crashLimit) {
        const wait = Backoff.delay(count) * 1000;
        this.retries.set(dir, { count, at: Date.now() + wait });
        setTimeout(() => this.events.send({ character: s.of }), wait).unref();
        return;
      }
      this.retries.delete(dir);
      this.failed.add(dir);
    }).finally(() => {
      this.drawing = null;
      if (this.current.get(s.character) !== dir) {
        this.drop(dir);
        again = true;
      }
      if (again) this.events.send({ character: s.of });
    });
  }
}
