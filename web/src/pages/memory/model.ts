import { localMidnight, type Fact, type FactKind, type MemorySource, type WireFactVersion } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { DAY } from '../../domain/units';
import i18next from '../../i18n';
import { unmasked } from '../../i18n/unmask';
import type { PluginState } from '../../shell/plugins';
import { offReason, switchRoute, type Blocked } from '../../shell/switches';

/** Source words: short tag and full name, read in the display language; the key is `?src=`'s short form. */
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
/** Who wrote a version (`GET /memory/facts/{id}/versions` `by`). */
export const byText = (by: NonNullable<WireFactVersion['by']>): string => (by === 'character' ? i18next.t('common:nav.operator') : i18next.t(`memory:by.${by}`));
export const SRC_ORDER: MemorySource[] = ['asserted_by_user', 'observed_context', 'confirmed_by_user', 'inferred_hypothesis'];

/**
 * The line under 来源 in the detail; a confirmed fact read from an episode was seen before it was confirmed. No evidence at all:
 * 新增, onboarding's name and birthday, or a rewrite that dropped its episode refs (api/memory.py, memory.py `_revise`).
 */
export function howText(f: Pick<Fact, 'source' | 'evidence'>): string {
  const bare = f.evidence.length === 0;
  if (f.source === 'asserted_by_user') return i18next.t(bare ? 'memory:how.manual' : 'memory:how.asserted');
  if (f.source === 'observed_context') return i18next.t('memory:how.observed');
  if (f.source === 'inferred_hypothesis') return i18next.t('memory:how.inferred');
  if (bare) return i18next.t('memory:how.confirmedManual');
  return f.evidence.some((r) => r.startsWith('episode:')) ? i18next.t('memory:how.confirmedObserved') : i18next.t('memory:how.confirmedInferred');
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
/** A category's name in the display language. */
export const catName = (c: Cat): string => (c === 'about' ? i18next.t('common:nav.profile') : i18next.t(`memory:cat.${c}`));
const CAT_OF: Record<FactKind, Cat> = { name: 'about', birthday: 'about', fact: 'other', preference: 'pref', agreement: 'deal', experience: 'exp' };
/** A `fact` that reads as a field (时区：上海) is about the user; other facts are clues, kept with their evidence. */
export const catOf = (f: Pick<Fact, 'kind' | 'text'>): Cat => (f.kind === 'fact' && FIELD.test(f.text) ? 'about' : CAT_OF[f.kind]);
export const catLabel = (f: Pick<Fact, 'kind' | 'text'>) => catName(catOf(f));

/** Categories 新增 may take, with the kind each writes; name and birthday stay with onboarding. */
export const ADD_CATS: Array<{ kind: FactKind; cat: Cat }> = [
  { kind: 'preference', cat: 'pref' },
  { kind: 'agreement', cat: 'deal' },
  { kind: 'experience', cat: 'exp' },
  { kind: 'fact', cat: 'other' },
];

/** The line a fact shows: name and birthday carry their label, everything else is the text itself. */
export const factText = (f: Pick<Fact, 'kind' | 'text'>) => {
  const text = unmasked(f.text);
  return f.kind === 'name' ? i18next.t('memory:fact.name', { text }) : f.kind === 'birthday' ? i18next.t('memory:fact.birthday', { text }) : text;
};

export const isCandidate = (f: Fact) => f.state === 'candidate';

/** What keeps 档案 (the memory page's tab and the home page's key) from use: AI 对话 itself off, whichever kernel runs the chat. */
export const profileBlock = (plugins: PluginState): Blocked | undefined =>
  plugins.light_ai ? undefined : { reason: offReason('light_ai'), to: switchRoute('light_ai'), prerequisite: false };
/** memory.py STALE_AFTER: unused for 30 days. */
export const isDormant = (f: Fact) => f.stale === true;

/** Whole calendar days from `then` to `now` (0 = same day). */
const daysAgo = (then: number, now: number) => Math.round((localMidnight(now) - localMidnight(then)) / DAY);

export const md = (t: number) => `${new Date(t).getMonth() + 1}/${new Date(t).getDate()}`;
/** 「2026.11.04」. */
export const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
};

/** 「今天」「昨天」「10月8日」. */
export function dayText(t: number, now: number): string {
  const d = daysAgo(t, now);
  const x = new Date(t);
  return d === 0 ? i18next.t('memory:day.today') : d === 1 ? i18next.t('memory:day.yesterday') : i18next.t('memory:day.date', { month: x.getMonth() + 1, day: x.getDate() });
}

/** 「今天 14:22」「昨天 21:30」「10月8日 20:14」. */
export function stamp(t: number, now: number): string {
  return `${dayText(t, now)} ${formatClock(t)}`;
}

/** Uses per day over the last 14 days (index 13 = today) from `recent_uses`. */
export function useSpark(f: Fact, now: number): number[] {
  const out = Array<number>(14).fill(0);
  for (const u of f.uses) {
    const d = daysAgo(u.at, now);
    if (d >= 0 && d < 14) out[13 - d] = (out[13 - d] ?? 0) + 1;
  }
  return out;
}

/** agentd keeps the latest RECENT_USES (5) uses per fact; a full list means 5 or more. */
const RECENT_CAP = 5;
/** 「近 14 天用到 N 次」's N: uses of the last 14 days, 5+ once the kept list is full; null when there are none. */
export function recentText(f: Fact, now: number): string | null {
  const n = sum(useSpark(f, now));
  return n === 0 ? null : f.uses.length >= RECENT_CAP && n === f.uses.length ? `${RECENT_CAP}+` : String(n);
}

/** Facts recorded per day over the last 14 days (candidates are not memory yet). */
export function added14(facts: readonly Fact[], now: number): number[] {
  const out = Array<number>(14).fill(0);
  for (const f of facts) {
    if (isCandidate(f)) continue;
    const d = daysAgo(f.recorded_at, now);
    if (d >= 0 && d < 14) out[13 - d] = (out[13 - d] ?? 0) + 1;
  }
  return out;
}

export const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

export type Sort = 'new' | 'used' | 'idle';
export const SORTS: Sort[] = ['new', 'used', 'idle'];
const lastUse = (f: Fact) => f.last_used_at ?? f.recorded_at;
export const SORTERS: Record<Sort, (a: Fact, b: Fact) => number> = {
  new: (a, b) => b.recorded_at - a.recorded_at,
  used: (a, b) => b.uses.length - a.uses.length || lastUse(b) - lastUse(a),
  idle: (a, b) => lastUse(a) - lastUse(b),
};

/** Search over the shown text, the source words and the category name. */
export function matches(f: Fact, q: string): boolean {
  const s = q.trim().toLowerCase();
  return !s || `${factText(f)} ${SRC[f.source].short}${SRC[f.source].full} ${catLabel(f)}`.toLowerCase().includes(s);
}

/** A short `标签：值` fact of the about group (时区：上海) files under 关于你. */
export const FIELD = /^(时区|城市|所在城市|所在地|职业|语言|タイムゾーン|都市|居住地|職業|言語|timezone|city|language)[：:]\s*(.{1,40})$/i;

/** The nameplate: what she calls the user. */
export interface Plate {
  name: string | null;
}

export function plateOf(facts: readonly Fact[]): Plate {
  return { name: facts.find((f) => !isCandidate(f) && f.kind === 'name')?.text ?? null };
}
