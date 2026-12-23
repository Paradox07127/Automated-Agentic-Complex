// agentd conversation and memory rows → domain objects.
import i18next from '../../i18n';
import type { AppTime, Conversation, Episode, Fact, FactUse, Message } from '../context';
import type { FactKind } from '../states';
import { DAY, isoToMs, secToMs, secToMsOrNull } from '../units';
import type {
  WireAttention,
  WireConversation,
  WireEpisode,
  WireFact,
  WireObservationDetail,
  WireSummaryRun,
  WireTurn,
} from '../wire';

// ---- conversation ----

const sameLocalDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** agentd (personal/history.py) names a new topic 「新对话」 in every language; shown in the display language. */
export const topicTitle = (title: string): string => (title === '新对话' ? i18next.t('domain:conversation.unnamed') : title);

export function fromConversation(w: WireConversation, nowMs: number): Conversation {
  const updated = secToMs(w.updated_at);
  return {
    id: w.id,
    character_id: w.character_id,
    title: topicTitle(w.title),
    group: i18next.t(`domain:conversation.group.${w.pinned ? 'pinned' : sameLocalDay(updated, nowMs) ? 'today' : 'earlier'}`),
    updated_at: updated,
    created_at: secToMs(w.created_at),
    revision: w.revision,
    pinned: w.pinned,
    active: w.active,
    turn_count: w.turn_count,
    preview: w.preview,
    archived: w.archived,
  };
}

/** Conversation turns, oldest first, as a me / ai message pair each. */
export function turnsToMessages(turns: readonly WireTurn[]): Message[] {
  const out: Message[] = [];
  for (const t of turns) {
    const start = secToMs(t.started_at);
    const end = secToMsOrNull(t.ended_at);
    const his = t.source === 'text' || t.source === 'voice';
    if (t.user_text && his) out.push({ kind: 'me', at: start, text: t.user_text });
    // A completed line of his with no reply and nothing else keeps a row; the chat page tells an empty reply from a question to him.
    const empty = t.state === 'completed' && his && !t.guide_actions?.length;
    // Deleting a memory blanks the words of the turns that used it, his too (history.py retract); any other end keeps his.
    const removed = t.state === 'cancelled' && his && !t.user_text && !t.reply;
    if (t.reply || (t.turn_id && (empty || ['failed', 'cancelled', 'interrupted'].includes(t.state))))
      out.push({
        kind: 'ai',
        at: end ?? start,
        text: t.reply,
        turn_ms: end == null ? 0 : end - start,
        ...(t.turn_id ? { turn_id: t.turn_id } : {}),
        // agentd also cancels a reply it told whole (a corrected memory takes it back), so one that keeps its words has no state.
        ...(t.state === 'cancelled' && t.reply ? {} : { state: removed ? 'removed' : t.state }),
        source: t.source,
        character_id: t.character_id,
        ...(t.guide_actions ? { guide_actions: t.guide_actions } : {}),
        ...(t.learned ? { learned: t.learned } : {}),
      });
  }
  return out;
}

const STALE_AFTER_MS = 30 * DAY;
const EPISODE_REF = /^episode:(\d+)@(\d{4}-\d{2}-\d{2})$/;

export function fromFact(w: WireFact, nowMs: number): Fact {
  const lastUsed = secToMsOrNull(w.last_used_at);
  const recorded = secToMs(w.recorded_at);
  const uses: FactUse[] = w.recent_uses.map((u) => ({ at: secToMs(u.at), line_id: u.line_id, how: u.mode }));
  const episodeRefs = w.evidence.flatMap((e) => {
    const m = EPISODE_REF.exec(e);
    return m?.[1] && m[2] ? [{ id: m[1], date: m[2] }] : [];
  });
  return {
    id: w.fact_id,
    version: w.version,
    owner: w.owner,
    kind: w.kind as FactKind,
    text: w.text,
    source: w.source,
    ...(w.state === 'candidate' ? { state: 'candidate' as const } : {}),
    recorded_at: recorded,
    how: i18next.t(`domain:fact.source.${w.source}`),
    // An agentd before use_count sends only the kept uses.
    use_count: w.use_count ?? w.recent_uses.length,
    last_used_at: lastUsed,
    uses,
    evidence: w.evidence,
    episode_refs: episodeRefs,
    locked: w.locked,
    quiet: w.quiet,
    ...(nowMs - (lastUsed ?? recorded) > STALE_AFTER_MS ? { stale: true } : {}),
  };
}

export function fromEpisode(w: WireEpisode): Episode {
  return {
    id: String(w.id),
    start: isoToMs(w.start),
    end: isoToMs(w.end),
    title: w.title,
    apps: w.apps,
    ...(w.description != null ? { description: w.description } : {}),
  };
}

export function fromAttention(w: WireAttention): AppTime[] {
  return w.items.map((i) => ({ app: i.key, seconds: i.seconds }));
}

/** `/diag/observations/<id>` with epoch-ms times. */
export interface ObservationDetail {
  id: string;
  mode: string;
  status: string;
  reason: string | null;
  app: string | null;
  requestedAt: number | null;
  observedAt: number | null;
  current: boolean;
  description: string | null;
  truncated: boolean;
  usedInLastTurn: boolean | null;
}

export function fromObservationDetail(w: WireObservationDetail): ObservationDetail {
  return {
    id: w.request_id,
    mode: w.mode,
    status: w.status,
    reason: w.reason,
    app: w.app,
    requestedAt: w.requested_at == null ? null : isoToMs(w.requested_at),
    observedAt: w.observed_at == null ? null : isoToMs(w.observed_at),
    current: w.current,
    description: w.description,
    truncated: w.description_truncated,
    usedInLastTurn: w.used_in_last_turn,
  };
}

/** One `/summary/runs` row with epoch-ms times. */
export interface SummaryRun {
  id: string;
  kind: string;
  at: number;
  outcome: string;
  error: string | null;
  durationMs: number;
  backend: string;
  model: string;
  episodeId: number | null;
}

export function fromSummaryRun(w: WireSummaryRun): SummaryRun {
  return {
    id: w.run_id,
    kind: w.kind,
    at: isoToMs(w.started_at),
    outcome: w.outcome,
    error: w.error,
    durationMs: w.duration_ms,
    backend: w.backend,
    model: w.model,
    episodeId: w.episode_id,
  };
}
