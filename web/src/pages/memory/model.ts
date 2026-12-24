import { dayKey, localMidnight, type Fact, type FactKind, type MemorySource } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { DAY } from '../../domain/units';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import type { PluginState } from '../../shell/plugins';
import { offReason, switchRoute, type Blocked } from '../../shell/switches';

/** Source words, read in the display language; the key is `?src=`'s short form. */
const src = (s: MemorySource, key: string) => ({
  key,
  get short() {
    return i18next.t(`memory:src.short.${s}`);
  },
  get full() {
    return i18next.t(`domain:fact.source.${s}`);
  },
});
export const SRC: Record<MemorySource, { readonly short: string; readonly full: string; key: string }> = {
  asserted_by_user: src('asserted_by_user', 'asserted'),
  observed_context: src('observed_context', 'observed'),
  confirmed_by_user: src('confirmed_by_user', 'confirmed'),
  inferred_hypothesis: src('inferred_hypothesis', 'inferred'),
};
export const SRC_ORDER: MemorySource[] = ['asserted_by_user', 'observed_context', 'confirmed_by_user', 'inferred_hypothesis'];

/**
 * The line under 来源 in the detail; a confirmed fact read from an episode was seen before it was confirmed. No evidence at all:
 * 新增, onboarding's name and birthday, or a rewrite of one she had not taken from the user's words (memory.py `_correct`).
 */
export function howText(f: Fact): string {
  const bare = f.evidence.length === 0;
  if (f.source === 'asserted_by_user') return i18next.t(bare ? 'memory:how.manual' : 'memory:how.asserted');
  if (f.source === 'observed_context') return i18next.t('memory:how.observed');
  if (f.source === 'inferred_hypothesis') return i18next.t('memory:how.inferred');
  if (bare) return i18next.t('memory:how.confirmedManual');
  if (f.evidence.some((ref) => ref.startsWith('integration:'))) return i18next.t('memory:how.confirmedExternal');
  return f.episode_refs.length > 0 ? i18next.t('memory:how.confirmedObserved') : i18next.t('memory:how.confirmedInferred');
}

/** The archive's categories over agentd's kinds (memory.py KINDS); 档案 is the nameplate, not a cell. */
export type Cat = 'about' | 'pref' | 'deal' | 'exp' | 'other';
export const CATS: Array<{ id: Cat; en: string }> = [
  { id: 'about', en: 'Profile' },
  { id: 'pref', en: 'Preference' },
  { id: 'deal', en: 'Agreement' },
  { id: 'exp', en: 'Experience' },
  { id: 'other', en: 'Clue' },
];
export const catName = (c: Cat): string => (c === 'about' ? i18next.t('common:nav.profile') : i18next.t(`memory:cat.${c}`));
const CAT_OF: Record<FactKind, Cat> = { name: 'about', birthday: 'about', fact: 'other', preference: 'pref', agreement: 'deal', experience: 'exp' };
export const catOf = (f: Pick<Fact, 'kind'>): Cat => CAT_OF[f.kind];
export const catLabel = (f: Pick<Fact, 'kind'>) => catName(catOf(f));

/** The kinds 新增 writes, one per category; 称呼 and 生日 are offered beside them while there is none. */
export const ADD_CATS: Array<{ kind: FactKind; cat: Cat }> = [
  { kind: 'preference', cat: 'pref' },
  { kind: 'agreement', cat: 'deal' },
  { kind: 'experience', cat: 'exp' },
  { kind: 'fact', cat: 'other' },
];

export const factText = (f: Pick<Fact, 'kind' | 'text'>) => {
  const text = unmasked(f.text);
  return f.kind === 'name' ? i18next.t('memory:fact.name', { text }) : f.kind === 'birthday' ? i18next.t('memory:fact.birthday', { text }) : text;
};

/** What keeps 档案 (the memory page's tab and the home page's key) from use: AI 对话 itself off, whichever kernel runs the chat. */
export const profileBlock = (plugins: PluginState): Blocked | undefined =>
  plugins.light_ai ? undefined : { reason: offReason('light_ai'), to: switchRoute('light_ai'), prerequisite: false };

/** Whole calendar days from `then` to `now` (0 = same day). */
const daysAgo = (then: number, now: number) => Math.round((localMidnight(now) - localMidnight(then)) / DAY);

/** 「2026.11.04」. */
export const ymd = (t: number) => dayKey(t).replaceAll('-', '.');

export function dayText(t: number, now: number): string {
  const d = daysAgo(t, now);
  const x = new Date(t);
  return d === 0 ? i18next.t('memory:day.today') : d === 1 ? i18next.t('memory:day.yesterday') : i18next.t('memory:day.date', { month: x.getMonth() + 1, day: x.getDate() });
}

export function stamp(t: number, now: number): string {
  return `${dayText(t, now)} ${formatClock(t)}`;
}

export type Sort = 'new' | 'used' | 'idle';
export const SORTS: Sort[] = ['new', 'used', 'idle'];
const lastUse = (f: Fact) => f.last_used_at ?? f.recorded_at;
export const SORTERS: Record<Sort, (a: Fact, b: Fact) => number> = {
  new: (a, b) => b.recorded_at - a.recorded_at,
  used: (a, b) => b.use_count - a.use_count || lastUse(b) - lastUse(a),
  idle: (a, b) => lastUse(a) - lastUse(b),
};

export function matches(f: Fact, q: string): boolean {
  const s = q.trim().toLowerCase();
  return !s || `${factText(f)} ${SRC[f.source].short}${SRC[f.source].full} ${catLabel(f)}`.toLowerCase().includes(s);
}
