import type { OffsetStore } from '../../common/desktop-follow.ts';
import type { PanelKind, UserOffset } from '../../common/desktop-layout.ts';
import { readJson, writeJson } from '../files.ts';

const PREFIX = 'desktopPanelOffset.v3.';
const SIDES = new Set(['left', 'right', 'above', 'below']);

export class OffsetFile implements OffsetStore {
  private readonly path: string;
  private readonly log: (line: string) => void;
  private cache: Record<string, unknown> | null = null;
  private writable = false;

  constructor(path: string, log: (line: string) => void) {
    this.path = path;
    this.log = (line) => log(`DESKTOP offsets_${line}`);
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
    const saved = readJson(this.path, this.log);
    this.writable = saved !== null;
    return this.cache = saved ?? {};
  }

  private write(value: Record<string, unknown>): void {
    this.cache = value;
    if (this.writable) writeJson(this.path, value, this.log);
  }
}
