import type { CanonicalTaskId, Message, Question, Task } from '../../domain';
import i18next from '../../i18n';

const among = <T extends string>(ids: readonly T[], id: string): id is T => (ids as readonly string[]).includes(id);

/** Turn end states worth a word at the reply's end (history.py STATES). */
const TURN_STATE = ['cancelled', 'interrupted', 'failed'] as const;
export const turnState = (state: string): string | undefined => (among(TURN_STATE, state) ? i18next.t(`chat:turn.state.${state}`) : undefined);

/** Turn sources other than typed text (history.py SOURCES). */
const TURN_SOURCE = ['voice', 'proactive', 'announce', 'ritual', 'gift', 'tap'] as const;
export const turnSource = (source: string): string | undefined => (among(TURN_SOURCE, source) ? i18next.t(`chat:turn.source.${source}`) : undefined);

const OUTCOME = ['succeeded', 'failed', 'needs_review'] as const;

/** 「已完成 · 通过」 style line for a run's end (`agent_run` phase and outcome). */
export function runEndLabel(phase: string, outcome: string | null): string {
  if (phase !== 'completed') return turnState(phase) ?? phase;
  return outcome && among(OUTCOME, outcome) ? i18next.t('chat:turn.completedWith', { outcome: i18next.t(`chat:turn.outcome.${outcome}`) }) : i18next.t('common:status.completed');
}

/** The conversation stream: its turns as agentd stored them, with the conversation's role tasks and requests placed at their creation times. */
export function chatStream(turns: readonly Message[], tasks: readonly Task[], requests: readonly Question[], allowedTools: readonly Extract<Message, { kind: 'tool' }>[] = []): Message[] {
  const extra = [
    ...allowedTools.map((m) => ({ at: m.at ?? 0, m })),
    ...tasks.map((t) => ({ at: t.created_at, m: { kind: 'task', task_id: t.id as CanonicalTaskId } as Message })),
    ...requests.map((q) => ({ at: q.since, m: { kind: 'question', question_id: q.id, at: q.since } as Message })),
  ].sort((a, b) => a.at - b.at);
  const out: Message[] = [];
  let i = 0;
  for (const m of turns) {
    const at = 'at' in m ? (m.at ?? null) : null;
    for (let x = extra[i]; at != null && x && x.at < at; x = extra[++i]) out.push(x.m);
    out.push(m);
  }
  return [...out, ...extra.slice(i).map((x) => x.m)];
}
