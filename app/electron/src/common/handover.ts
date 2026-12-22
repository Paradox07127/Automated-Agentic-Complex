// 交给她: which part of a drop on her
// is a character, a dance or a motion to import, the drops waiting for the desktop layer, and what an Option-held
// drag release over a window does.
import { i18n } from './i18n.ts';
import { BGM_EXTENSIONS, CHARACTER_DROP_EXTENSIONS, extensionOf } from './imports.ts';
import { isObject } from './json.ts';
import type { DropItem } from './stack-cards.ts';

type Json = Record<string, unknown>;

const AUDIO_EXTENSIONS = new Set(BGM_EXTENSIONS);

/** `character`: the files for `character.import`; `dance`: those for the dance page's scan, VMDs first; `source` and `bgm`: the
 *  motion to import and its music. */
export interface DropSplit { character: string[]; dance: string[]; source: string | null; bgm: string | null; rest: DropItem[] }

const MOTION_EXTENSIONS = new Set(['bvh', 'vrma']);
const VMD = new Set(['vmd']);
const CHARACTER = new Set(CHARACTER_DROP_EXTENSIONS);

/** Every VMD, with the first audio file, for the dance page; else that audio rides with the motion (the first BVH/VRMA). With a
 *  package, a model or an archive among them, the dance's files go to that import too, which tells them apart. Everything else goes
 *  to the stack. */
export function splitMotion(items: DropItem[]): DropSplit {
  const path = (item: DropItem, extensions: Set<string>): string | null =>
    (item.kind === 'file' && extensions.has(extensionOf(item.path)) ? item.path : null);
  const vmdIndices = items.flatMap((i, n) => (path(i, VMD) !== null ? [n] : []));
  const sourceIndex = items.findIndex((i) => path(i, MOTION_EXTENSIONS) !== null);
  const bgmIndex = vmdIndices.length > 0 || sourceIndex >= 0 ? items.findIndex((i) => path(i, AUDIO_EXTENSIONS) !== null) : -1;
  const bgm = bgmIndex < 0 ? null : path(items[bgmIndex]!, AUDIO_EXTENSIONS);
  const vmds = vmdIndices.map((n) => path(items[n]!, VMD)!);
  const dance = vmds.length > 0 && bgm !== null ? [...vmds, bgm] : vmds;
  const character = items.flatMap((i) => path(i, CHARACTER) ?? []);
  return {
    character: character.length > 0 ? [...character, ...dance] : [],
    dance: character.length > 0 ? [] : dance,
    source: sourceIndex < 0 ? null : path(items[sourceIndex]!, MOTION_EXTENSIONS),
    bgm: dance.length > 0 ? null : bgm,
    rest: items.filter((i, n) => path(i, CHARACTER) === null && n !== sourceIndex && n !== bgmIndex && !vmdIndices.includes(n)),
  };
}

/** The drop message's items, as her host sends them. */
export function dropEventItems(items: Record<string, string>[]): DropItem[] {
  return items.map((i): DropItem => (i.kind === 'file' ? { kind: 'file', path: i.path! }
    : i.kind === 'url' ? { kind: 'url', url: i.url! } : { kind: 'text', text: i.text! }));
}

export interface Drop { items: DropItem[]; truncated: boolean }

/** DropBacklog: drops that arrived before the desktop layer was up, the last 4. */
export class DropBacklog {
  static readonly limit = 4;
  private drops: Drop[] = [];

  get count(): number { return this.drops.length; }

  add(items: DropItem[], truncated: boolean): void {
    this.drops.push({ items, truncated });
    if (this.drops.length > DropBacklog.limit) this.drops.shift();
  }

  /** All waiting drops, oldest first; the backlog is empty afterwards. */
  drain(): Drop[] {
    const drops = this.drops;
    this.drops = [];
    return drops;
  }
}

/** The `window` desktop command the 快速输入 page attaches (web `bridge/desktop.ts`). */
export type WindowCommand = { kind: 'window'; windowId: number; pid: number; app: string | null; bundleId: string | null; title: string | null };

interface PointWindow { windowId: number; pid: number; title: string | null; app: string | null; bundleId: string | null }

/** `windows.at_point`'s `window` asked with `include_titles`; null for none. */
export function pointWindow(result: Json): PointWindow | null {
  const w = result.window;
  if (!isObject(w) || typeof w.window_id !== 'number' || typeof w.pid !== 'number') return null;
  return { windowId: w.window_id, pid: w.pid, title: typeof w.title === 'string' ? w.title : null,
    app: typeof w.app_name === 'string' ? w.app_name : null, bundleId: typeof w.app_id === 'string' ? w.app_id : null };
}

/** An Option-held drag release over `window`; `allowsText` is the screen context policy's `text`. */
export function windowHandover(optionDown: boolean, allowsText: boolean, window: PointWindow | null):
  { kind: 'ignore' } | { kind: 'refuse'; text: string } | WindowCommand {
  if (!optionDown) return { kind: 'ignore' };
  if (!allowsText) return { kind: 'refuse', text: i18n.t('appCommon:handover.textOff') };
  if (window === null) return { kind: 'refuse', text: i18n.t('appCommon:handover.noWindow') };
  return { kind: 'window', ...window };
}
