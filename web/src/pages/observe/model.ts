// 观察页的派生计算：应用排名和分类色、片段内各应用分钟。
import type { AppTime, Episode } from '../../domain';
import { MINUTE } from '../../domain/units';

export interface ObsSegment {
  id: string;
  app: string;
  t0: number;
  t1: number;
}

export interface ObsShot {
  t: number;
  app: string;
}

/** The server's own rest bucket in `/attention/summary`. */
const REST_KEY = '其他';

export type Cat = 1 | 2 | 3 | 'other';

/** Apps by today's foreground time: the first three get category colours 1–3, the rest are 其他. */
export interface AppRank {
  order: string[];
}

export function rankFromSummary(apps: ReadonlyArray<AppTime>): AppRank {
  return { order: apps.filter((a) => a.app !== REST_KEY).sort((a, b) => b.seconds - a.seconds).map((a) => a.app) };
}

/** Minutes of `s` inside [a, b]. */
export const overlapMin = (s: { t0: number; t1: number }, a: number, b: number) => Math.max(0, (Math.min(b, s.t1) - Math.max(a, s.t0)) / MINUTE);

export const catOf = (rank: AppRank, app: string): Cat => {
  const i = rank.order.indexOf(app);
  return i >= 0 && i < 3 ? ((i + 1) as Cat) : 'other';
};
export const colorOf = (c: Cat) => `var(--ef-cat-${c})`;

/** Apps used inside an episode, most first; minutes only when the per-span events exist. */
export function episodeApps(e: Episode, segs: ReadonlyArray<ObsSegment> | null, end: number): Array<{ app: string; minutes: number | null }> {
  if (!segs) return e.apps.map((app) => ({ app, minutes: null }));
  const m: Record<string, number> = {};
  for (const s of segs) m[s.app] = (m[s.app] ?? 0) + overlapMin(s, e.start, e.end ?? end);
  return Object.entries(m)
    .map(([app, v]) => ({ app, minutes: Math.round(v) }))
    .filter((x) => x.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes);
}
