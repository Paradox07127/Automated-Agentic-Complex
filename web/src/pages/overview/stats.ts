// 每日简报统计页的纯计算：日期范围、每小时柱的类别分段、状态带、同小时均值、热点图分级、时长写法。
import { dayKey } from '../../domain';
import i18next from '../../i18n';
import { STANCES, type BriefCategory, type BriefRangeDay, type Stance } from './briefDay';

export type View = 'd' | '7' | '30';
export const VIEWS: View[] = ['d', '7', '30'];

/** agentd answers /brief/day and /brief/range back to 90 days. */
export const MAX_BACK = 90;

/** `YYYY-MM-DD` moved by `n` local days. */
export function shift(date: string, n: number): string {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + n).getTime());
}

/** Local midnight of a `YYYY-MM-DD`, in ms. */
export const dayStart = (date: string) => new Date(`${date}T00:00:00`).getTime();

/** The days a range view reads, ending on `date`; never past agentd's 90 days. */
export function rangeOf(view: '7' | '30', date: string, today: string): { from: string; to: string } {
  const from = shift(date, 1 - Number(view));
  const floor = shift(today, -MAX_BACK);
  return { from: from < floor ? floor : from, to: date };
}

export const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** Each hour's mean over the recorded `days`; null when they hold nothing to compare with. */
export function hourAvg(days: readonly BriefRangeDay[]): number[] | null {
  const kept = days.filter((d) => d.recorded);
  if (!kept.some((d) => d.total.active_min > 0)) return null;
  return Array.from({ length: 24 }, (_, h) => sum(kept.map((d) => d.active_min[h] ?? 0)) / kept.length);
}

/** Shade level 0–4 of `v` between the range's quietest day `lo` and busiest `hi` (both above 0): 0 for none, `lo` 1,
 *  `hi` 4, so days that differ a little still read apart. */
export function heatLevel(v: number, lo: number, hi: number): 0 | 1 | 2 | 3 | 4 {
  if (v <= 0) return 0;
  if (hi <= lo) return 4;
  return Math.min(4, 1 + Math.floor(((v - lo) / (hi - lo)) * 3.999)) as 1 | 2 | 3 | 4;
}

/** Minutes rounded to whole minutes, as hours and the minutes left over. */
export function hoursMinutes(min: number): { h: number; m: number } {
  const total = Math.round(min);
  return { h: Math.floor(total / 60), m: total % 60 };
}

/** Minutes as `7h 42m`, `44m` under an hour. */
export function hm(min: number): string {
  const { h, m } = hoursMinutes(min);
  return h ? i18next.t('overview:stats.hm', { h, m: String(m).padStart(2, '0') }) : i18next.t('overview:stats.m', { m });
}

/** Minutes in words: `1 小时 32 分`, `1 小时`, `44 分钟`. */
export function dur(min: number): string {
  const { h, m } = hoursMinutes(min);
  return i18next.t(h ? (m ? 'overview:stats.dur.hm' : 'overview:stats.dur.h') : 'overview:stats.dur.m', { h, m });
}

/** Seconds as `6m 10s`, `24s` under a minute, `44m` from an hour up (as hm). */
export function ms(sec: number): string {
  const total = Math.round(sec);
  if (total >= 3600) return hm(total / 60);
  const m = Math.floor(total / 60);
  return m ? i18next.t('overview:stats.ms', { m, s: String(total % 60).padStart(2, '0') }) : i18next.t('overview:stats.s', { s: total });
}

/** `M.DD` of a `YYYY-MM-DD`. */
export function md(date: string): string {
  const [, m = 0, d = 0] = date.split('-').map(Number);
  return `${m}.${String(d).padStart(2, '0')}`;
}

/** The four parts of an hour's bar: 工作, 沟通, 娱乐, 其他. */
type CatGroup = 'work' | 'comm' | 'fun' | 'other';
export const CAT_GROUPS: CatGroup[] = ['work', 'comm', 'fun', 'other'];

/** agentd's app categories (character/behavior.py) by part; any other category is 其他. */
const GROUP_OF: Record<string, CatGroup> = {
  coding: 'work',
  terminal: 'work',
  writing: 'work',
  spreadsheet: 'work',
  assistant: 'work',
  canvas: 'work',
  reading: 'work',
  remote_desktop: 'work',
  chat: 'comm',
  meeting: 'comm',
  browsing: 'fun',
  video: 'fun',
  media: 'fun',
  game: 'fun',
};

export const groupOf = (category: string): CatGroup => GROUP_OF[category] ?? 'other';

/** Each hour's bar split into parts, one row an hour: in CAT_GROUPS order, or in STANCES order. */
export interface HourStack {
  of: 'cat' | 'state';
  rows: number[][];
}

/** null without hourly category data; the minutes no category claims go to 其他, so the parts add up to `total[h]`. */
export function hourStack(categories: readonly BriefCategory[], total: readonly number[]): HourStack | null {
  const cats = categories.filter((c) => c.hours.length === 24);
  if (cats.length === 0) return null;
  const rows = Array.from({ length: 24 }, (_, h) => {
    const parts = CAT_GROUPS.map((g) => sum(cats.filter((c) => groupOf(c.key) === g).map((c) => c.hours[h] ?? 0)));
    const all = total[h] ?? 0;
    const got = sum(parts);
    // Categories never draw past the hour's total: over it, they shrink to fit; under it, the rest is 其他.
    if (got > all) return parts.map((v) => (got ? (v * all) / got : 0));
    parts[3]! += all - got;
    return parts;
  });
  return { of: 'cat', rows };
}

/** Her minutes in each stance by hour. */
export const stanceStack = (hours: Record<Stance, number[]> | null): HourStack => ({
  of: 'state',
  rows: Array.from({ length: 24 }, (_, h) => STANCES.map((k) => hours?.[k]?.[h] ?? 0)),
});

/** Her stance with the most minutes in each hour; null for an hour with none. */
export function stanceBand(hours: Record<Stance, number[]> | null): Array<Stance | null> | null {
  if (!hours) return null;
  return Array.from({ length: 24 }, (_, h) => {
    let best: Stance | null = null;
    for (const k of STANCES) if ((hours[k]?.[h] ?? 0) > (best ? (hours[best]?.[h] ?? 0) : 0)) best = k;
    return best;
  });
}
