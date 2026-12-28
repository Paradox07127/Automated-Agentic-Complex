import { BGM_EXTENSIONS, CHARACTER_DROP_EXTENSIONS, extensionOf, LYRICS_EXTENSIONS } from './imports.ts';
import type { DropItem } from './stack-cards.ts';

const AUDIO_EXTENSIONS = new Set(BGM_EXTENSIONS);
const LYRICS = new Set(LYRICS_EXTENSIONS);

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
  const lyrics = vmds.length > 0 && character.length === 0 ? files(LYRICS) : [];
  const used = new Set<DropItem | undefined>([...character, ...vmds, source, bgm, ...lyrics]);
  return {
    character: character.length > 0 ? [...character.map((i) => i.path), ...dance] : [],
    dance: character.length > 0 ? [] : [...dance, ...lyrics.map((i) => i.path)],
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
