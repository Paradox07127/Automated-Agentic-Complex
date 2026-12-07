// 交给她: which part of a drop on her
// is a motion to import, the drops waiting for the desktop layer, and what an Option-held drag release
// over a window does.
import { i18n } from './i18n.ts';
import { BGM_EXTENSIONS } from './imports.ts';
import { isObject } from './json.ts';
import type { DropItem } from './stack-cards.ts';

type Json = Record<string, unknown>;

const AUDIO_EXTENSIONS = new Set(BGM_EXTENSIONS);

/** NSString `pathExtension`, lowercased: none for a name that only starts with a dot. */
function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).at(-1) ?? path, dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export interface DropSplit { source: string | null; extras: string[]; bgm: string | null; rest: DropItem[] }

const MOTION_EXTENSIONS = new Set(['vmd', 'bvh', 'vrma']);
const VMD = new Set(['vmd']);

/** The motion (the first VMD/BVH/VRMA), the other VMDs alongside a VMD (motion_tool sorts extras as MMD files) and the first
 *  audio file only alongside one; everything else goes to the stack. */
export function splitMotion(items: DropItem[]): DropSplit {
  const path = (item: DropItem, extensions: Set<string>): string | null =>
    (item.kind === 'file' && extensions.has(extensionOf(item.path)) ? item.path : null);
  const sourceIndex = items.findIndex((i) => path(i, MOTION_EXTENSIONS) !== null);
  if (sourceIndex < 0) return { source: null, extras: [], bgm: null, rest: items };
  const vmd = path(items[sourceIndex]!, VMD) !== null;
  const extraIndices = vmd ? items.flatMap((i, n) => (n !== sourceIndex && path(i, VMD) !== null ? [n] : [])) : [];
  const bgmIndex = items.findIndex((i) => path(i, AUDIO_EXTENSIONS) !== null);
  return {
    source: path(items[sourceIndex]!, MOTION_EXTENSIONS),
    extras: extraIndices.map((n) => path(items[n]!, VMD)!),
    bgm: bgmIndex < 0 ? null : path(items[bgmIndex]!, AUDIO_EXTENSIONS),
    rest: items.filter((_, n) => n !== sourceIndex && n !== bgmIndex && !extraIndices.includes(n)),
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
export type WindowCommand = { kind: 'window'; windowId: number; pid: number; app: string | null; title: string | null };

export interface PointWindow { windowId: number; pid: number; title: string | null; app: string | null }

/** `windows.at_point`'s `window` asked with `include_titles`; null for none. */
export function pointWindow(result: Json): PointWindow | null {
  const w = result.window;
  if (!isObject(w) || typeof w.window_id !== 'number' || typeof w.pid !== 'number') return null;
  return { windowId: w.window_id, pid: w.pid, title: typeof w.title === 'string' ? w.title : null,
    app: typeof w.app_name === 'string' ? w.app_name : null };
}

/** An Option-held drag release over `window`; `allowsText` is the screen context policy's `text`. */
export function windowHandover(optionDown: boolean, allowsText: boolean, window: PointWindow | null):
  { kind: 'ignore' } | { kind: 'refuse'; text: string } | WindowCommand {
  if (!optionDown) return { kind: 'ignore' };
  if (!allowsText) return { kind: 'refuse', text: i18n.t('appCommon:handover.textOff') };
  if (window === null) return { kind: 'refuse', text: i18n.t('appCommon:handover.noWindow') };
  return { kind: 'window', ...window };
}
