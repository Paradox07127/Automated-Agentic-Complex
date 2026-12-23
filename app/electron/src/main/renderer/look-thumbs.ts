// The wardrobe's picture of each look of the character on the desktop: drawn by the renderer apart from what the desktop
// shows (C3 `capture_looks`), kept under the user data directory by character, package and look list, and served as
// `characters/<id>/looks/<look id>.png`.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Backoff } from '../../common/agentd.ts';
import type { ModValues } from '../../common/looks.ts';
import { PushSource } from '../../common/push.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import type { LooksRequest } from './link.ts';

/** The pixels of a picture: twice the wardrobe's 138×128 cell. */
const LOOK_THUMB_SIZE = { width: 276, height: 256 } as const;

/** What of HostLink the pictures need. */
export interface ThumbsLink {
  readonly connected: boolean;
  readonly hidden: boolean;
  readonly currentCharacter: string | null;
  readonly hello: { capabilities: readonly string[] } | null;
  captureLooks(r: LooksRequest): Promise<string[]>;
}

/** A character's looks as the list gives them, with the package and overlay directory they are drawn from. */
interface LookSource {
  character: string;
  /** The package file, an absolute path; another version is another file. */
  package: string;
  overlay: string | null;
  looks: { id: string; kind?: string }[];
  /** The layers the desktop hides and her mod settings by look, which the pictures are drawn with. */
  hiddenLayers?: string[];
  modSettings?: Record<string, ModValues>;
}

interface LookThumbsOptions {
  dir: string;
  link: ThumbsLink;
  log(line: string): void;
}

const DIR_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
/** A look id that stays one path part of the address. */
const addressable = (id: string) => !/[/\\\0]/.test(id) && id !== '.' && id !== '..';

export class LookThumbs {
  /** `{character}` once new pictures of her are on disk (`character.onLooks`). */
  readonly events = new PushSource('looks', { replay: false });
  /** The directory of each character's pictures at the looks it was last listed with. */
  private readonly current = new Map<string, string>();
  private running = false;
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

  /** The addresses of `s`'s pictures on disk, by look id; asks the renderer for the others in the background when it shows her. */
  urls(s: LookSource): Record<string, string> {
    if (!DIR_NAME.test(s.character)) return {};
    const root = join(this.o.dir, s.character), dir = join(root, this.stamp(s));
    if (this.current.get(s.character) !== dir) {
      this.current.set(s.character, dir);
      this.dropOthers(root, dir);
    }
    const out: Record<string, string> = {}, missing: { id: string; file: string }[] = [];
    for (const { id } of s.looks.filter((l) => addressable(l.id))) {
      const file = join(dir, `${hash(id)}.png`);
      if (statSync(file, { throwIfNoEntry: false })?.isFile() === true) out[id] = `${SCHEME}://${HOST}/characters/${s.character}/looks/${encodeURIComponent(id)}.png`;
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

  /** The package file, its size and time, each look with the time of its import report, which a new import of it changes,
   *  and its mod settings, and the hidden layers. */
  private stamp(s: LookSource): string {
    const st = statSync(s.package, { throwIfNoEntry: false });
    const looks = s.looks.map((l) => [l.id, l.kind ?? '', s.overlay === null ? 0
      : statSync(join(s.overlay, 'provenance', `outfit-${l.id}.json`), { throwIfNoEntry: false })?.mtimeMs ?? 0, s.modSettings?.[l.id] ?? {}]);
    return hash(JSON.stringify([s.package, st?.size ?? 0, st?.mtimeMs ?? 0, looks, s.hiddenLayers ?? []]));
  }

  /** Pictures of her other versions and look lists go. */
  private dropOthers(root: string, keep: string): void {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) if (join(root, name) !== keep) rmSync(join(root, name), { recursive: true, force: true });
  }

  /** One request at a time, only while the renderer shows her, is linked, lists capture_looks and she is not hidden. */
  private draw(s: LookSource, dir: string, looks: { id: string; file: string }[]): void {
    const link = this.o.link;
    if (this.running || this.failed.has(dir) || Date.now() < (this.retries.get(dir)?.at ?? 0) || !link.connected || link.hidden || link.currentCharacter !== s.character
      || link.hello?.capabilities.includes('capture_looks') !== true) return;
    this.running = true;
    mkdirSync(dir, { recursive: true });
    const mods = Object.fromEntries(looks.flatMap(({ id }) => (s.modSettings?.[id] !== undefined ? [[id, s.modSettings[id]]] : [])));
    link.captureLooks({ package: s.package, overlay: s.overlay, character: s.character, ...LOOK_THUMB_SIZE, looks,
      ...(s.hiddenLayers?.length ? { hidden_layers: s.hiddenLayers } : {}), ...(Object.keys(mods).length > 0 ? { mod_settings: mods } : {}) }).then((written) => {
      this.o.log(`look thumbs ${s.character}: ${written.length} of ${looks.length} drawn`);
      this.retries.delete(dir);
      if (written.length > 0) this.events.send({ character: s.character });
    }, (e: unknown) => {
      const { code, message } = e as { code?: unknown; message?: unknown };
      this.o.log(`look thumbs ${s.character}: not drawn (${String(code)}${message !== code ? ` ${String(message)}` : ''})`);
      // `failed` is the renderer's ack refusing this package and looks, or the link lost (link.ts `disconnected`), which passes.
      if (code === 'failed' && message !== 'disconnected') return void this.failed.add(dir);
      const count = (this.retries.get(dir)?.count ?? 0) + 1;
      if (count < Backoff.crashLimit) return void this.retries.set(dir, { count, at: Date.now() + Backoff.delay(count) * 1000 });
      this.retries.delete(dir);
      this.failed.add(dir);
    }).finally(() => { this.running = false; });
  }
}
