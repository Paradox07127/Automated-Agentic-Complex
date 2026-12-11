// 行为决策's decision read: behavior.ticked events from /trace/decisions.
import { get } from '../../bridge/agentd';
import { isoToMs, isoWithOffset } from '../../domain';
import type { WireTraceEvent } from './wire';

/** Who settled her activity: behavior.ticked `reason`, hard_rule for the Director's hard schedule, else rules. */
export type BeatSource = 'rules' | 'hard';

/** One behavior.ticked that chose an activity. */
export interface Beat {
  id: string;
  at: number;
  chosen: string;
  source: BeatSource;
}

/** readBeats asks agentd for at most this many decisions, newest first. */
export const BEAT_LIMIT = 200;

const SOURCE: Record<string, BeatSource> = { hard_rule: 'hard' };

/** behavior.ticked since `since`, oldest first. */
export async function readBeats(since: number): Promise<Beat[]> {
  const r = await get<{ events: WireTraceEvent[] }>(`/trace/decisions?kind=behavior.ticked&since=${encodeURIComponent(isoWithOffset(since))}&limit=${BEAT_LIMIT}`);
  return r.events
    .filter((e) => e.kind === 'behavior.ticked' && typeof e.attrs.chosen === 'string')
    .map((e) => ({ id: e.event_id, at: isoToMs(e.t_wall), chosen: e.attrs.chosen as string, source: SOURCE[String(e.attrs.reason)] ?? 'rules' }))
    .sort((a, b) => a.at - b.at);
}
