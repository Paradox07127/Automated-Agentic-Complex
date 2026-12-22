// 记忆管线的读法：四个工位的状态、传送带、顶栏一句话，全部由回包推出，不另取数据。
import type { VisualStateKey } from '../../domain/states';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { stateVisual } from '../../domain/status';
import { isoToMsOrNull } from '../../domain/units';
import i18next from '../../i18n';
import { runError, runState } from './labels';

export type StationId = 'obs' | 'interp' | 'mem' | 'store';
export const STATIONS: readonly StationId[] = ['obs', 'interp', 'mem', 'store'];
export const isStation = (v: string | null): v is StationId => v != null && (STATIONS as readonly string[]).includes(v);

/** 全站状态词：在跑 / 空闲 / 堵住 / 出错了 / 已暂停 / 待确认，加上读取中和读不到。 */
export type Phase = 'run' | 'idle' | 'block' | 'fail' | 'pause' | 'wait' | 'loading' | 'unread';
const PHASE_KEY: Readonly<Record<Phase, VisualStateKey>> = {
  run: 'running',
  idle: 'idle',
  block: 'blocked',
  fail: 'failed',
  pause: 'paused',
  wait: 'waiting',
  loading: 'idle',
  unread: 'idle',
};
const phaseLabel = (p: Phase): string => {
  switch (p) {
    case 'run':
      return i18next.t('common:status.running');
    case 'idle':
      return i18next.t('common:status.idle');
    case 'block':
      return stateVisual('blocked').label;
    case 'pause':
      return stateVisual('paused').label;
    case 'loading':
      return i18next.t('common:status.loading');
    default:
      return i18next.t(`pipeline:model.phase.${p}`);
  }
};
export const phaseOf = (p: Phase): { key: VisualStateKey; label: string } => ({ key: PHASE_KEY[p], label: phaseLabel(p) });

export interface StationState {
  phase: Phase;
  why: string | null;
}

const at = (phase: Phase, why: string | null = null): StationState => ({ phase, why });

/** /diag/state observation 和 budget.screenshots 里工位要的几项。 */
export interface ObsSeen {
  off?: boolean;
  paused_until?: string | null;
  quiet_until?: string | null;
  meeting?: boolean;
  pending?: ReadonlyArray<unknown>;
}

/** 观察：关 / 暂停 / 安静 / 开会 → 已暂停；额度用完 → 堵住；有等待中的请求 → 在跑。 */
export function obsState(o: ObsSeen | undefined, shots: { used: number; limit: number } | null): StationState {
  if (o?.off) return at('pause', i18next.t('pipeline:model.why.obsOff'));
  const paused = isoToMsOrNull(o?.paused_until);
  if (paused != null) return at('pause', i18next.t('pipeline:model.why.pausedUntil', { time: formatClock(paused) }));
  const quiet = isoToMsOrNull(o?.quiet_until);
  if (quiet != null) return at('pause', i18next.t('pipeline:model.why.quietUntil', { time: formatClock(quiet) }));
  if (o?.meeting) return at('pause', i18next.t('pipeline:model.why.meeting'));
  if (shots && shots.limit > 0 && shots.used >= shots.limit) return at('block', i18next.t('pipeline:model.why.shotsUsedUp'));
  const n = o?.pending?.length ?? 0;
  return n > 0 ? at('run', i18next.t('pipeline:model.why.queued', { count: n })) : at('idle');
}

/** 理解：最近一次在跑 → 在跑；完成 → 空闲，写上次的时间；失败、中断、取消、退回 → 出错了（原因用回包的 error，否则那个结果）。 */
export function interpState(runs: ReadonlyArray<{ at: number; outcome: string; error: string | null }>): StationState {
  const last = runs[0];
  if (!last) return at('idle');
  if (last.outcome === 'running') return at('run', i18next.t('pipeline:model.why.interpStarted', { time: formatClock(last.at) }));
  if (last.outcome !== 'completed') return at('fail', runError(last.error) ?? runState(last.outcome) ?? i18next.t('pipeline:model.why.interpFailed'));
  return at('idle', i18next.t('pipeline:model.why.last', { time: formatClock(last.at) }));
}

/** 整理只看后台整理的批次：记忆暂停 → 已暂停；今日额度用完 → 堵住；最新一批在跑 → 在跑；失败或退回 → 出错了。 */
export function memState(paused: boolean, capped: boolean, extract: ReadonlyArray<{ at: number; end: number | null; state: string }>): StationState {
  if (paused) return at('pause', i18next.t('pipeline:model.why.memPaused'));
  if (capped) return at('block', i18next.t('pipeline:model.why.memCapped'));
  const last = extract[0];
  if (!last) return at('idle');
  if (last.state === 'running') return at('run', i18next.t('pipeline:model.why.memStarted', { time: formatClock(last.at) }));
  if (last.state === 'failed') return at('fail', i18next.t('pipeline:model.why.memFailed'));
  if (last.state === 'rejected') return at('fail', i18next.t('pipeline:labels.runState.rejected'));
  return at('idle', i18next.t('pipeline:model.why.last', { time: formatClock(last.end ?? last.at) }));
}

export const storeState = (candidates: number): StationState => (candidates > 0 ? at('wait', i18next.t('pipeline:model.why.entries', { count: candidates })) : at('idle'));

export type BeltTone = 'fail' | 'block' | 'pause' | null;

/** 一条带子的样子只看它下游的工位：出错红、堵住橙、暂停灰，否则照常。 */
const beltTone = (down: Phase, stale: boolean): BeltTone => (stale ? 'pause' : down === 'fail' || down === 'block' || down === 'pause' ? down : null);

export type States = Readonly<Record<StationId, StationState>>;

/** 三条带子：观察→理解（观察堵住时算它自己的）、合流进整理、整理→记忆库（记忆库待确认或整理出错时照常）。 */
export function belts(s: States, stale: boolean): [BeltTone, BeltTone, BeltTone] {
  const first = s.obs.phase === 'block' ? s.obs.phase : s.interp.phase;
  const last = s.store.phase === 'wait' || s.mem.phase === 'fail' ? 'idle' : s.store.phase;
  return [beltTone(first, stale), beltTone(s.mem.phase, stale), beltTone(last, stale)];
}

/** 出事的工位：先出错，再堵住。 */
export const troubled = (s: States): StationId | null => STATIONS.find((k) => s[k].phase === 'fail') ?? STATIONS.find((k) => s[k].phase === 'block') ?? null;

/** 顶栏一句话：几处出错 / 堵住 / 暂停，否则全线正常；还在读或有工位读不到时不写。 */
export function lineWord(s: States): { phase: 'fail' | 'block' | 'pause' | 'ok'; text: string } | null {
  if (STATIONS.some((k) => s[k].phase === 'loading' || s[k].phase === 'unread')) return null;
  for (const phase of ['fail', 'block', 'pause'] as const) {
    const n = STATIONS.filter((k) => s[k].phase === phase).length;
    if (n > 0) return { phase, text: i18next.t('pipeline:model.line.trouble', { count: n, state: phaseLabel(phase) }) };
  }
  return { phase: 'ok', text: i18next.t('pipeline:model.line.ok') };
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
