// Character page agentd reads and writes: wire shapes in, domain objects out.
import { AgentdCallError, del, get, isConflict, post, put, request, seg } from '../../bridge/agentd';
import { codeText, conflictText, serverFaultText } from '../../domain/errorText';
import i18next from '../../i18n';
import { getPlugins } from '../../shell/plugins';
import {
  characterStateReset,
  fromCharacterState,
  fromStatePoint,
  fromTaskRow,
  isoToMs,
  isoWithOffset,
  msToEpochSec,
  type CharacterState,
  type StatePoint,
  type WireCharacterState,
  type WireStatePoint,
  type WireTaskRow,
} from '../../domain';

export type StateRange = '24h' | '7d';

/** Who settled her activity: behavior.ticked `reason`, hard_rule for the Director's hard schedule, else rules. */
export type BeatSource = 'rules' | 'hard';

/** One behavior.ticked that chose an activity. */
export interface Beat {
  id: string;
  at: number;
  chosen: string;
  source: BeatSource;
}

interface WireDecision {
  event_id: string;
  kind: string;
  t_wall: string;
  attrs: Record<string, unknown>;
}

const SPAN_MS: Record<StateRange, number> = { '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000 };
/** agentd's upper bound; a week at one row a minute can still pass it, and then the oldest rows are left out. */
export const HISTORY_LIMIT = 5000;

const noState = (e: unknown) => e instanceof AgentdCallError &&
  ((e.status === 503 && e.code === 'no_state') || (e.status === 409 && e.code === 'no_character'));

/** GET /character/state; null while agentd has no state yet (503 no_state). */
export async function readState(): Promise<CharacterState | null> {
  try {
    return fromCharacterState(await get<WireCharacterState>('/character/state'));
  } catch (e) {
    if (noState(e)) return null;
    throw e;
  }
}

/** GET /character/state/history for the range ending at `now`, oldest first; empty without a state. */
export async function readHistory(range: StateRange, now: number): Promise<StatePoint[]> {
  const since = msToEpochSec(now - SPAN_MS[range]);
  try {
    const r = await get<{ items: WireStatePoint[] }>(`/character/state/history?since=${since}&limit=${HISTORY_LIMIT}`);
    return r.items.map(fromStatePoint);
  } catch (e) {
    if (noState(e)) return [];
    throw e;
  }
}

/** DELETE /character/state for the character whose state was read; agentd answers with the fresh state. */
export async function resetState(s: CharacterState): Promise<CharacterState> {
  return fromCharacterState(await del<WireCharacterState>('/character/state', characterStateReset(s)));
}

const SOURCE: Record<string, BeatSource> = { hard_rule: 'hard' };

/** behavior.ticked since `since`, oldest first. */
export async function readBeats(since: number): Promise<Beat[]> {
  const r = await get<{ events: WireDecision[] }>(`/trace/decisions?kind=behavior.ticked&since=${encodeURIComponent(isoWithOffset(since))}&limit=200`);
  return r.events
    .filter((e) => e.kind === 'behavior.ticked' && typeof e.attrs.chosen === 'string')
    .map((e) => ({ id: e.event_id, at: isoToMs(e.t_wall), chosen: e.attrs.chosen as string, source: SOURCE[String(e.attrs.reason)] ?? 'rules' }))
    .sort((a, b) => a.at - b.at);
}

/** Character tasks running now among the newest 100 (`/agent/tasks`, agentd's page maximum); a switch pauses their input for a moment. None without 派发任务与定时任务. */
export async function readRunningTasks(): Promise<Array<{ title: string }>> {
  if (!getPlugins().personal_agent) return [];
  const r = await get<{ tasks: WireTaskRow[] }>('/agent/tasks?limit=100');
  return r.tasks.map((row) => fromTaskRow(row)).filter((t) => t.status === 'running');
}

/** Who asked for one of her motions: a chat reply, she herself while idle, or the user's 生成. */
export type HerMotionSource = 'chat' | 'ambient' | 'try';

/** One of her motions (agentd's motion library row) for the current character's package version. */
export interface HerMotion {
  id: string;
  prompt: string;
  source: HerMotionSource;
  seconds: number;
  kept: boolean;
}

interface WireHerMotion {
  id: string;
  prompt: string;
  source: HerMotionSource;
  length_s: number;
  created: number;
  plays: number;
  kept: boolean;
}

const herMotion = (w: WireHerMotion): HerMotion => ({ id: w.id, prompt: w.prompt, source: w.source, seconds: w.length_s, kept: w.kept });

/** GET /motions/library: newest first; `recentLimit` is how many not-kept ones agentd keeps. */
export const readHerMotions = () =>
  get<{ motions: WireHerMotion[]; recent_limit: number }>('/motions/library').then((r) => ({ rows: r.motions.map(herMotion), recentLimit: r.recent_limit }));

/** PUT /motions/library/<id>: a kept motion stays until the user deletes it; 409 library_full past agentd's limit. */
export const keepHerMotion = (id: string, kept: boolean) => put<WireHerMotion>(`/motions/library/${seg(id)}`, { kept }).then(herMotion);

/** DELETE /motions/library/<id>, which answers 204 without a body. */
export async function forgetHerMotion(id: string): Promise<void> {
  const res = await request<null>('DELETE', `/motions/library/${seg(id)}`);
  if (res.status === 204) return;
  const message = res.error?.detail ?? res.error?.code ?? `HTTP ${res.status}`;
  throw new AgentdCallError(res.status, res.error?.code ?? `http_${res.status}`, res.error?.detail, res.body, message);
}

/** POST /motions/library/<id>/play: she does it once on the desktop; `reason` when she would not take it now (`busy`, …). */
export const playHerMotion = (id: string) => post<{ accepted: boolean; reason?: string }>(`/motions/library/${seg(id)}/play`);

const HER_REASONS = ['offline', 'plugin_off', 'unknown_motion', 'library_full', 'busy'] as const;

/** What the user reads for a failed motion-list call or a refused play (`busy`, …). */
export function herMotionReason(e: unknown): string {
  const code = typeof e === 'string' ? e : e instanceof AgentdCallError ? e.code : '';
  const known = HER_REASONS.find((r) => r === code);
  if (known) return i18next.t(`character:herMotions.reason.${known}`);
  return typeof e === 'string' ? i18next.t('character:herMotions.reason.other', { reason: e }) : failure(e).text;
}

const REASONS = ['no_state', 'invalid_character_id', 'invalid_since', 'invalid_limit', 'not_found'] as const;
const reason = (code: string) =>
  (REASONS as readonly string[]).includes(code) ? i18next.t(`character:api.reason.${code as (typeof REASONS)[number]}`) : undefined;

export type Failure = { kind: 'offline' | 'conflict' | 'other'; text: string };

/** What the page says about a failed agentd call. */
export function failure(e: unknown): Failure {
  if (e instanceof AgentdCallError) {
    if (e.code === 'offline') return { kind: 'offline', text: i18next.t('character:api.offline') };
    const fault = serverFaultText(e);
    if (fault) return { kind: 'other', text: fault };
    if (isConflict(e)) return { kind: 'conflict', text: conflictText() };
    return { kind: 'other', text: reason(e.code) ?? (e.status === 0 ? i18next.t('character:api.notSent') : codeText(e.code) ?? i18next.t('character:api.status', { status: e.status })) };
  }
  return { kind: 'other', text: i18next.t('character:api.noReason') };
}
