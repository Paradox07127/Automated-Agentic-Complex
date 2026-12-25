// agentd task, pending and session rows → domain objects.
import i18next from '../../i18n';
import type { SessionState } from '../states';
import { secToMs, secToMsOrNull } from '../units';
import type { WireApproval, WireInteraction, WireSession, WireWork } from '../wire';
import type { Approval, Question, Session, Task } from '../work';
import { sessionName } from './names';
import { pathParts } from '../../../../protocol/ui-bridge/values.mts';

export const AGENT_NAME: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agentd: 'Agentic Complex',
};
const agentName = (key: string) => AGENT_NAME[key] ?? key;

/** What an engine calls a tool it only names by kind (ACP ToolKind). */
const CALL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const;
function toolName(w: WireApproval): string {
  const kind = w.work ? CALL_KINDS.find((k) => k === w.tool_name) : undefined;
  return kind ? i18next.t(`features:approval.callKind.${kind}`) : (w.tool_name ?? '');
}

/** Who asks: she, the engine that works for her, or a coding session. */
function approvalSource(w: WireApproval): string {
  if (w.work) return w.work.agent ? i18next.t('features:approval.harnessOrigin', { agent: w.work.agent }) : i18next.t('domain:pending.operatorApproval');
  // The session id stays in display_session; the card shows it only as a tooltip.
  return w.cwd ? `${agentName(w.source)} │ ${sessionName(w.cwd)}` : agentName(w.source);
}

/** `/approvals` card read at `fetchedAtMs`. */
export function fromApproval(w: WireApproval, fetchedAtMs: number): Approval {
  const tool = toolName(w);
  return {
    id: w.request_id,
    kind: 'approval',
    task_id: w.kind === 'dispatch' ? w.request_id : (w.work?.job_id ?? null),
    title: w.title ?? [tool, w.tool_summary].filter(Boolean).join(': '),
    ...(w.title != null ? { asks: w.title } : {}),
    work: w.work,
    source: approvalSource(w),
    since: secToMs(w.created_at),
    generation: w.generation,
    approval_kind: w.kind,
    agent: w.source,
    display_session: w.display_session,
    session_id: w.session_id,
    tool,
    ...(w.tool_summary ? { cmd: w.tool_summary } : {}),
    ...(w.content_preview != null ? { content_preview: w.content_preview } : {}),
    ...(w.content_preview_truncated ? { content_truncated: true, content_len: w.content_preview_length } : {}),
    summary_truncated: w.summary_truncated,
    ...(w.summary_length != null ? { orig_len: w.summary_length } : {}),
    cwd: w.cwd,
    dangerous: w.dangerous,
    ...(w.danger_rule != null ? { danger_rule: w.danger_rule } : {}),
    ...(w.trace_id != null ? { trace_id: w.trace_id } : {}),
    options: w.options,
    session_scope: w.session_scope,
    dispatch: w.dispatch
      ? {
          target: w.dispatch.target,
          cwd: w.dispatch.cwd,
          source: w.dispatch.source,
          utterance: w.dispatch.utterance,
          modes: w.dispatch.modes,
          mode: w.dispatch.mode,
          once: w.dispatch.once,
          cwd_from: w.dispatch.cwd_from,
          ...(w.dispatch.title != null ? { title: w.dispatch.title } : {}),
        }
      : null,
    status: w.status,
    seconds_left: w.seconds_left,
    fetched_at: fetchedAtMs,
    scope_ok: w.options.includes('allow_session'),
  };
}

/** `/agent/interactions` request. */
export function fromInteraction(w: WireInteraction): Question {
  const questions = w.data.questions.map((q) => ({
    id: q.id,
    question: q.question,
    options: q.options ?? [],
  }));
  const first = questions[0];
  const jobId = w.data.job_id;
  const kept = w.answer as { answers: Record<string, string[]>; error?: string | null } | null;
  return {
    id: w.request_id,
    kind: 'question',
    task_id: jobId,
    title: first?.question ?? '',
    source: i18next.t('common:nav.operator'),
    since: secToMs(w.created_at),
    revision: w.revision,
    questions,
    run_id: w.run_id,
    job_id: jobId,
    generation: w.generation,
    ...(kept?.error ? { stuck: { answers: kept.answers, error: kept.error } } : {}),
    conversation_id: w.conversation_id,
  };
}

/** One `/work` row. */
export function fromWork(w: WireWork): Task {
  return {
    ...w,
    // agentd blanks the title when the words that named the work are taken back.
    title: w.title || i18next.t('overview:running.withdrawn'),
    created_at: secToMs(w.created_at),
    started_at: secToMsOrNull(w.started_at),
    ended_at: secToMsOrNull(w.ended_at),
    files: w.files.map((f) => ({ ...f, name: pathParts(f.path).at(-1) ?? f.path })),
    steps: [],
  };
}

const SESSION_STATES: ReadonlySet<string> = new Set(['running', 'awaiting_approval', 'awaiting_input', 'error', 'idle', 'accepted', 'thinking', 'running_tool', 'interrupted']);
/** registry.py states with no work in progress. */
const IDLE_STATES: ReadonlySet<string> = new Set(['done', 'stale']);

/** `/sessions` row. */
export function fromSession(w: WireSession): Session {
  return {
    id: w.session_id,
    kind: w.own ? 'code' : 'ext',
    own: w.own,
    target: w.target,
    // An external row's session_id is the registry's display_session.
    display_session: w.own ? null : w.session_id,
    agent: agentName(w.target),
    title: w.title ?? (w.cwd ? sessionName(w.cwd) : agentName(w.target)),
    state: (SESSION_STATES.has(w.state) ? w.state : IDLE_STATES.has(w.state) ? 'idle' : 'running') as SessionState,
    since: secToMs(w.updated_at),
    started_at: secToMsOrNull(w.started_at),
    cwd: w.cwd ?? '',
    ...(w.own && w.archived ? { archived: true } : {}),
  };
}
