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

/** The days a range view reads, ending on `date`; never past agentd's 90 days. */
export function rangeOf(view: '7' | '30', date: string, today: string): { from: string; to: string } {
  const from = shift(date, 1 - Number(view));
  const floor = shift(today, -MAX_BACK);
  return { from: from < floor ? floor : from, to: date };
}

export const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** Each hour's mean over `days`; null when they hold nothing to compare with. */
export function hourAvg(days: readonly BriefRangeDay[]): number[] | null {
  if (!days.some((d) => d.total.active_min > 0)) return null;
  return Array.from({ length: 24 }, (_, h) => sum(days.map((d) => d.active_min[h] ?? 0)) / days.length);
}

export type Metric = 'active_min' | 'said' | 'tasks';
export const METRICS: Metric[] = ['active_min', 'said', 'tasks'];

/** Heat level 0–4 of `v` against the largest cell `max`; any value above 0 is at least 1. */
export function heatLevel(v: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (v <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((v / max) * 4))) as 1 | 2 | 3 | 4;
}

/** Minutes as `7h 42m`, `44m` under an hour. */
export function hm(min: number): string {
  const total = Math.round(min);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? i18next.t('overview:stats.hm', { h, m: String(m).padStart(2, '0') }) : i18next.t('overview:stats.m', { m });
}

/** Seconds as `6m 10s`, `24s` under a minute, `44m` from an hour up (as hm). */
export function ms(sec: number): string {
  if (sec >= 3600) return hm(sec / 60);
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  return m ? i18next.t('overview:stats.ms', { m, s: String(total % 60).padStart(2, '0') }) : i18next.t('overview:stats.s', { s: total });
}

/** `M.DD` of a `YYYY-MM-DD`. */
export function md(date: string): string {
  const [, m = 0, d = 0] = date.split('-').map(Number);
  return `${m}.${String(d).padStart(2, '0')}`;
}

/** Each hour's bar split by category: `keys` names the coloured parts (`other` merges the rest), each row holds one
 *  value per key and then what the categories leave of the hour's total, so the parts add up to `total[h]`. */
export interface HourStack {
  keys: string[];
  rows: number[][];
}

/** Up to 4 categories keep their own colour; past 4, the first 3 do and the rest is 其他. null without hourly data. */
export function hourStack(categories: readonly BriefCategory[], total: readonly number[]): HourStack | null {
  const cats = categories.filter((c) => Array.isArray(c.hours) && c.hours.length === 24);
  if (cats.length === 0) return null;
  const own = cats.length > 4 ? cats.slice(0, 3) : cats;
  const rest = cats.slice(own.length);
  const keys = [...own.map((c) => c.key), ...(rest.length ? ['other'] : [])];
  const rows = Array.from({ length: 24 }, (_, h) => {
    const parts = [...own.map((c) => c.hours[h] ?? 0), ...(rest.length ? [sum(rest.map((c) => c.hours[h] ?? 0))] : [])];
    const all = total[h] ?? 0;
    const got = sum(parts);
    // Categories never draw past the hour's total: over it, they shrink to fit; under it, the rest stays plain.
    const fit = got > all ? parts.map((v) => (got ? (v * all) / got : 0)) : parts;
    return [...fit, Math.max(0, all - sum(fit))];
  });
  return { keys, rows };
}

/** Her stance with the most minutes in each hour; null for an hour with none. */
export function stanceBand(hours: Record<Stance, number[]> | null): Array<Stance | null> | null {
  if (!hours) return null;
  return Array.from({ length: 24 }, (_, h) => {
    let best: Stance | null = null;
    for (const k of STANCES) if ((hours[k]?.[h] ?? 0) > (best ? (hours[best]?.[h] ?? 0) : 0)) best = k;
    return best;
  });
}
