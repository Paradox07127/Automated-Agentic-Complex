// The desktop panels' user offsets across launches: each under `desktopPanelOffset.v3.<kind>` in one JSON file of the
// support dir.
import { mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OffsetStore } from '../../common/desktop-follow.ts';
import type { PanelKind, UserOffset } from '../../common/desktop-layout.ts';
import { asObject } from '../../common/json.ts';
import { writeAtomic } from '../files.ts';

const PREFIX = 'desktopPanelOffset.v3.';
const SIDES = new Set(['left', 'right', 'above', 'below']);

export class OffsetFile implements OffsetStore {
  private readonly path: string;
  private readonly log: (line: string) => void;
  private cache: Record<string, unknown> | null = null;
  private mtimeMs: number | null | undefined = undefined;

  constructor(path: string, log: (line: string) => void) {
    this.path = path;
    this.log = log;
  }

  /** An entry that is not a side beside her with finite numbers reads as none. */
  get(kind: PanelKind): UserOffset | null {
    const d = this.read()[PREFIX + kind] as Record<string, unknown> | undefined;
    if (typeof d !== 'object' || d === null || typeof d.side !== 'string' || !SIDES.has(d.side)) return null;
    const { gap, along } = d;
    if (typeof gap !== 'number' || typeof along !== 'number' || !Number.isFinite(gap) || !Number.isFinite(along)) return null;
    return { side: d.side as UserOffset['side'], gap, along };
  }

  set(kind: PanelKind, offset: UserOffset): void {
    this.write({ ...this.read(), [PREFIX + kind]: { side: offset.side, gap: offset.gap, along: offset.along } });
  }

  clear(kind: PanelKind): void {
    const all = { ...this.read() };
    if (!(PREFIX + kind in all)) return;
    delete all[PREFIX + kind];
    this.write(all);
  }

  private diskMtime(): number | null {
    try {
      return statSync(this.path).mtimeMs;
    } catch {
      return null;
    }
  }

  private read(): Record<string, unknown> {
    const mtime = this.diskMtime();
    if (this.cache !== null && this.mtimeMs === mtime) return this.cache;
    if (mtime === null) {
      this.cache = {};
      this.mtimeMs = null;
      return this.cache;
    }
    let text: string | null = null, v: Record<string, unknown> | null = null;
    try {
      text = readFileSync(this.path, 'utf8');
      v = asObject(JSON.parse(text));
    } catch (e) {
      // Unread, it reads as empty; read but not JSON, it is moved aside below.
      if (text === null) this.log(`DESKTOP offsets_unreadable not read ${this.path}:${e instanceof Error ? e.message : String(e)}`);
    }
    this.cache = v ?? {};
    this.mtimeMs = mtime;
    if (text !== null && v === null) this.setAside();
    return this.cache;
  }

  /** To `<path>.unreadable`, replacing an older one, so the next write does not replace its bytes. */
  private setAside(): void {
    try {
      renameSync(this.path, `${this.path}.unreadable`);
      this.mtimeMs = null;
      this.log(`DESKTOP offsets_unreadable moved ${this.path} to ${this.path}.unreadable`);
    } catch (e) {
      this.log(`DESKTOP offsets_unreadable not moved ${this.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** A temp file renamed over the old one; a failed write is logged and the offset lasts this launch only. */
  private write(value: Record<string, unknown>): void {
    this.cache = value;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeAtomic(this.path, JSON.stringify(value));
      this.mtimeMs = this.diskMtime();
    } catch (e) {
      this.mtimeMs = this.diskMtime();
      this.log(`DESKTOP offsets_write_failed ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
