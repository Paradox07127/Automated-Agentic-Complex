import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import type { OffsetStore } from '../../common/desktop-follow.ts';
import type { PanelKind, UserOffset } from '../../common/desktop-layout.ts';
import { writeAtomic } from '../files.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

const PREFIX = 'desktopPanelOffset.v3.';
const SIDES = new Set(['left', 'right', 'above', 'below']);

export class OffsetFile implements OffsetStore {
  private readonly path: string;
  private readonly log: (line: string) => void;
  private cache: Record<string, unknown> | null = null;

  constructor(path: string, log: (line: string) => void) {
    this.path = path;
    this.log = log;
  }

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

  private read(): Record<string, unknown> {
    if (this.cache !== null) return this.cache;
    let text: string | null = null, v: Record<string, unknown> | null = null;
    try {
      text = readFileSync(this.path, 'utf8');
      v = asObject(JSON.parse(text));
    } catch (e) {
      if (text === null && (e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`DESKTOP offsets_unreadable not read ${this.path}:${errorText(e)}`);
    }
    this.cache = v ?? {};
    if (text !== null && v === null) this.setAside();
    return this.cache;
  }

  private setAside(): void {
    try {
      renameSync(this.path, `${this.path}.unreadable`);
      this.log(`DESKTOP offsets_unreadable moved ${this.path} to ${this.path}.unreadable`);
    } catch (e) {
      this.log(`DESKTOP offsets_unreadable not moved ${this.path}: ${errorText(e)}`);
    }
  }

  private write(value: Record<string, unknown>): void {
    this.cache = value;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeAtomic(this.path, JSON.stringify(value));
    } catch (e) {
      this.log(`DESKTOP offsets_write_failed ${errorText(e)}`);
    }
  }
}
