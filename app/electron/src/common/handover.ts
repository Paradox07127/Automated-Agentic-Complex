import { BGM_EXTENSIONS, CHARACTER_DROP_EXTENSIONS, extensionOf } from './imports.ts';
import { isObject } from './json.ts';
import type { DropItem } from './stack-cards.ts';

type Json = Record<string, unknown>;

const AUDIO_EXTENSIONS = new Set(BGM_EXTENSIONS);

export interface DropSplit { character: string[]; dance: string[]; source: string | null; bgm: string | null; rest: DropItem[] }

const MOTION_EXTENSIONS = new Set(['bvh', 'vrma']);
const VMD = new Set(['vmd']);
const CHARACTER = new Set(CHARACTER_DROP_EXTENSIONS);

export function splitMotion(items: DropItem[]): DropSplit {
  const files = (extensions: Set<string>) =>
    items.filter((i): i is Extract<DropItem, { kind: 'file' }> => i.kind === 'file' && extensions.has(extensionOf(i.path)));
  const vmds = files(VMD), character = files(CHARACTER), source = files(MOTION_EXTENSIONS)[0];
  const bgm = vmds.length > 0 || source ? files(AUDIO_EXTENSIONS)[0] : undefined;
  const dance = vmds.length > 0 ? [...vmds, ...(bgm ? [bgm] : [])].map((i) => i.path) : [];
  const used = new Set<DropItem | undefined>([...character, ...vmds, source, bgm]);
  return {
    character: character.length > 0 ? [...character.map((i) => i.path), ...dance] : [],
    dance: character.length > 0 ? [] : dance,
    source: source?.path ?? null,
    bgm: dance.length > 0 ? null : bgm?.path ?? null,
    rest: items.filter((i) => !used.has(i)),
  };
}

export function dropEventItems(items: Record<string, string>[]): DropItem[] {
  return items.map((i): DropItem => (i.kind === 'file' ? { kind: 'file', path: i.path! }
    : i.kind === 'url' ? { kind: 'url', url: i.url! } : { kind: 'text', text: i.text! }));
}

export type WindowCommand = { kind: 'window'; windowId: number; pid: number; app: string | null; bundleId: string | null; title: string | null };

interface PointWindow { windowId: number; pid: number; title: string | null; app: string | null; bundleId: string | null }

export function pointWindow(result: Json): PointWindow | null {
  const w = result.window;
  if (!isObject(w) || typeof w.window_id !== 'number' || typeof w.pid !== 'number') return null;
  return { windowId: w.window_id, pid: w.pid, title: typeof w.title === 'string' ? w.title : null,
    app: typeof w.app_name === 'string' ? w.app_name : null, bundleId: typeof w.app_id === 'string' ? w.app_id : null };
}
