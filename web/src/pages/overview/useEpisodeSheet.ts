// 片段抽屉的读取：片段（每日简报关时 agentd 回 plugin_off，抽屉显示失败），记忆按轻量 AI 读，应用排名只在屏幕感知开时读；demo 只在这里裁剪数据。
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { AgentdCallError, get } from '../../bridge/agentd';
import { useEpisodes } from '../../data/episodes';
import { useMemory } from '../../data/memory';
import { fromAttention, fromEpisode, type AppTime, type Episode, type Fact, type WireAttention } from '../../domain';
import type { DemoFlags } from '../../shell/demo';
import { usePlugins } from '../../shell/plugins';
import type { RegionSource } from '../../ui';
import { errorText, isMock, pageNow } from '../observe/data';
import { demo as slot } from '../observe/demoSlot';
import type { ObsSegment } from '../observe/model';

/** Demos that also draw the blocks waiting on per-span attention events. */
const B11_DEMOS = new Set(['full', 'paused']);

/** What the observation events would give: foreground spans and the pause span. */
export interface SpanData {
  segs: ObsSegment[];
  pause: { from: number; until: number } | null;
}

export interface EpisodeSheetData {
  now: number;
  /** What the sheet's Region reads; forced by `state=`, else the episodes read. */
  src: RegionSource<unknown>;
  episodes: Episode[];
  /** Today's apps by foreground time; none while 屏幕感知 is off. */
  apps: AppTime[];
  facts: Fact[];
  /** Null unless an observation-events demo is open on the fake bridge. */
  spans: SpanData | null;
}

function spansOf(demo: string | null, sparse: boolean): SpanData | null {
  const b11 = slot.b11;
  if (!isMock() || !demo || !B11_DEMOS.has(demo) || !b11) return null;
  const pause = demo === 'paused' ? b11.pause : null;
  const end = pause?.from ?? Infinity;
  const segs = b11.segments.filter((s) => s.t0 < end).map((s) => (s.t1 > end ? { ...s, t1: end } : s));
  return { segs: sparse ? segs.slice(0, 5) : segs, pause };
}

export function useEpisodeSheet(flags: DemoFlags, day: string): EpisodeSheetData {
  const { demo, state } = flags;
  const sparse = demo === 'sparse';
  const clock = pageNow();
  const plugins = usePlugins();
  const eps = useEpisodes(day);
  const att = useQuery({
    queryKey: ['observe', 'attention', 'app'],
    queryFn: async () => fromAttention(await get<WireAttention>('/attention/summary?by=app')).apps,
    enabled: plugins.screen_awareness,
  });
  // A disabled read still returns what it cached while 记忆 was on.
  const mem = useMemory({ enabled: plugins.light_ai });

  const empty = state === 'empty';
  const sourceOf = (q: UseQueryResult<unknown, Error>): RegionSource<unknown> => {
    if (state === 'loading') return { status: 'pending', data: undefined, isFetching: true };
    const error = state === 'error' ? new AgentdCallError(0, 'offline', undefined, null, 'offline') : q.error;
    return {
      status: error ? 'error' : q.status,
      data: q.data,
      error: error && new Error(errorText(error)),
      isFetching: q.isFetching,
      // The fake bridge answers at wall-clock time; its pages run on the fixture clock.
      dataUpdatedAt: (!isMock() && q.dataUpdatedAt) || clock,
      refetch: q.refetch,
    };
  };

  let episodes = empty ? [] : (eps.data?.episodes ?? []).map(fromEpisode);
  let apps = empty || !plugins.screen_awareness ? [] : (att.data ?? []);
  const spans = empty ? null : spansOf(demo, sparse);
  if (sparse) {
    episodes = episodes.slice(0, 2);
    apps = apps.slice(0, 2);
  }
  const pause = spans?.pause;
  if (pause) episodes = episodes.filter((e) => e.start < pause.from).map((e) => (e.end && e.end > pause.from ? { ...e, end: pause.from } : e));

  return {
    now: clock,
    src: sourceOf(eps),
    episodes,
    apps,
    facts: plugins.light_ai ? (mem.data?.facts ?? []) : [],
    spans,
  };
}
