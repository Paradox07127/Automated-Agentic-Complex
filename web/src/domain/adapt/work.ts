// agentd task, pending and session rows → domain objects.
import i18next from '../../i18n';
import type { CanonicalTaskId, DeliveryId, TaskKey } from '../ids';
import { toCanonical } from '../ids';
import type { SessionState, TaskSource, TaskStatus } from '../states';
import { secToMs, secToMsOrNull } from '../units';
import type { WireApproval, WireDelivery, WireInteraction, WireLedgerTask, WireRun, WireSession, WireTaskRow } from '../wire';
import type { Approval, Artifact, Delivery, Question, Session, Task, TaskVerify } from '../work';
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
    task_id: w.kind === 'dispatch' ? toCanonical(w.request_id) : w.work?.job_id ? `job:${w.work.job_id}` : null,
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
    task_id: jobId ? `job:${jobId}` : null,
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

function fromArtifact(w: WireDelivery['artifacts'][number]): Artifact {
  return {
    artifact_id: w.artifact_id,
    name: pathParts(w.path).at(-1) ?? w.path,
    path: w.path,
    absolute_path: w.absolute_path,
    version: w.version,
    opened: w.opened_at != null,
  };
}

export function fromDelivery(w: WireDelivery): Delivery {
  return {
    id: w.delivery_id as DeliveryId,
    task_id: w.canonical_task_id as CanonicalTaskId,
    version: w.delivery_version,
    revision: w.revision,
    generation: w.generation,
    run_id: w.run_id,
    job_id: w.job_id,
    title: w.title,
    summary: w.summary,
    outcome: w.outcome,
    redacted: w.redacted,
    state: w.state,
    produced_at: secToMs(w.produced_at),
    artifacts: w.artifacts.map(fromArtifact),
  };
}

const TERMINAL: ReadonlySet<string> = new Set(['succeeded', 'failed', 'denied', 'expired', 'cancelled', 'interrupted']);
const CODE_TARGETS: ReadonlySet<string> = new Set(['claude', 'codex']);

function sourceOf(jobId: string | null, target: string | undefined): TaskSource {
  if (jobId || target === 'character') return 'role';
  return target && CODE_TARGETS.has(target) ? 'code' : 'role';
}

function verifyOf(r: WireLedgerTask['result'] | undefined): TaskVerify | null {
  if (!r || (r.exit_code == null && r.output_tail == null && r.reason == null)) return null;
  return { exit_code: r.exit_code ?? null, output_tail: r.output_tail ?? null, reason: r.reason ?? null };
}

/** `/agent/tasks` row, with its `/tasks` ledger row when there is one and the run it points at for `started_at`. */
export function fromTaskRow(row: WireTaskRow, ledger?: WireLedgerTask, run?: WireRun): Task {
  const { target } = row;
  const source = sourceOf(row.job_id, target);
  const delivery = row.delivery ? fromDelivery(row.delivery) : null;
  const updated = secToMs(row.updated_at);
  const verify = verifyOf(ledger?.result);
  const currentRun = run?.run_id === row.run_id ? run : undefined;
  const ended = secToMsOrNull(currentRun?.ended_at);
  return {
    id: row.canonical_task_id as CanonicalTaskId,
    task_id: row.task_id,
    job_id: row.job_id,
    run_id: row.run_id,
    generation: row.generation,
    revision: row.revision,
    delivery,
    redacted: row.redacted,
    character_id: row.character_id,
    updated_at: updated,
    ...(target === 'claude' || target === 'codex' || target === 'character' ? { target } : {}),
    // agentd blanks the title when the words that named the task are taken back.
    title: row.title || i18next.t('overview:running.withdrawn'),
    source,
    ...(source === 'code' ? { agent: agentName(target) } : {}),
    status: row.state as TaskStatus,
    created_at: secToMs(row.created_at),
    started_at: currentRun ? secToMs(currentRun.started_at) : null,
    ended_at: ended ?? (TERMINAL.has(row.state) ? updated : null),
    ...(row.conversation_id ? { conversation_id: row.conversation_id } : {}),
    ...(ledger?.cwd ? { cwd: ledger.cwd } : {}),
    steps: [],
    ...(delivery?.summary ? { summary: delivery.summary } : {}),
    ...(verify ? { verify } : {}),
  };
}

export function fromLedgerTask(l: WireLedgerTask): Task {
  const source = sourceOf(null, l.target);
  const updated = secToMs(l.updated_at);
  const verify = verifyOf(l.result);
  return {
    id: toCanonical(l.task_id),
    task_id: l.task_id,
    job_id: null,
    run_id: null,
    generation: 0,
    revision: 0,
    delivery: null,
    redacted: false,
    character_id: null,
    updated_at: updated,
    ...(l.target === 'claude' || l.target === 'codex' || l.target === 'character' ? { target: l.target } : {}),
    title: l.title || i18next.t('overview:running.withdrawn'),
    source,
    ...(source === 'code' ? { agent: agentName(l.target) } : {}),
    status: l.state as TaskStatus,
    created_at: secToMs(l.created_at),
    started_at: l.state === 'proposed' || l.state === 'approved' ? null : secToMs(l.created_at),
    ended_at: TERMINAL.has(l.state) ? updated : null,
    cwd: l.cwd,
    steps: [],
    ...(verify ? { verify } : {}),
  };
}

/** A session as its own task row: an external one as `ext:<display_session>`, an own one no dispatch card names under its session id. */
function sessionTask(s: Session): Task {
  return {
    id: s.own ? (s.id as TaskKey) : `ext:${s.display_session ?? s.id}`,
    task_id: null,
    job_id: null,
    run_id: null,
    generation: 0,
    revision: 0,
    delivery: null,
    redacted: false,
    character_id: null,
    updated_at: s.since,
    title: s.title,
    source: s.own ? 'code' : 'ext',
    ...(s.own ? { target: s.target === 'codex' ? ('codex' as const) : ('claude' as const) } : {}),
    agent: s.agent,
    status: 'running',
    created_at: s.started_at ?? s.since,
    started_at: s.started_at ?? s.since,
    ended_at: null,
    cwd: s.cwd,
    steps: [],
  };
}

/**
 * One task list: `/agent/tasks` rows first; a ledger row already listed there as `task:<id>` is dropped;
 * every external session adds an `ext:` row, and every own session no dispatch card names a row of its own.
 */
export function mergeTasks(agentTasks: readonly Task[], ledger: readonly Task[], sessions: readonly Session[]): Task[] {
  // A job row carries its run's ledger id (`character-<run_id>`) as task_id; that ledger row is the same task.
  const seen = new Set<string>(agentTasks.flatMap((t) => (t.task_id ? [t.id, `task:${t.task_id}`] : [t.id])));
  return [...agentTasks, ...ledger.filter((t) => !seen.has(t.id)), ...sessions.filter((s) => !s.own || s.task_id === s.id).map(sessionTask)];
}

/** mergeTasks over the wire replies: each `/agent/tasks` row joined to its `/tasks` ledger row and its run. */
export function taskList(rows: readonly WireTaskRow[], ledger: readonly WireLedgerTask[], runs: readonly WireRun[], sessions: readonly Session[]): Task[] {
  // Reversed so the first row of an id wins, as a find would.
  const ledgerOf = new Map([...ledger].reverse().map((l) => [l.task_id, l]));
  const runOf = new Map([...runs].reverse().map((r) => [r.run_id, r]));
  return mergeTasks(
    rows.map((r) => fromTaskRow(r, r.task_id == null ? undefined : ledgerOf.get(r.task_id), r.run_id == null ? undefined : runOf.get(r.run_id))),
    ledger.map(fromLedgerTask),
    sessions,
  );
}

const SESSION_STATES: ReadonlySet<string> = new Set(['running', 'awaiting_approval', 'awaiting_input', 'error', 'idle', 'accepted', 'thinking', 'running_tool']);
/** registry.py states with no work in progress. */
const IDLE_STATES: ReadonlySet<string> = new Set(['done', 'stale']);

/** `/sessions` row. An own session's task is the ledger row of its dispatch card, else its own row; an external one maps to its `ext:` row. */
export function fromSession(w: WireSession): Session {
  // An external row's session_id is the registry's display_session.
  const display = w.own ? null : w.session_id;
  let task: TaskKey | null = null;
  if (w.own) task = w.task_id ? toCanonical(w.task_id) : (w.session_id as TaskKey);
  else task = `ext:${display}`;
  return {
    id: w.session_id,
    task_id: task,
    kind: w.own ? 'code' : 'ext',
    own: w.own,
    target: w.target,
    display_session: display,
    agent: agentName(w.target),
    title: w.title ?? (w.cwd ? sessionName(w.cwd) : agentName(w.target)),
    state: (SESSION_STATES.has(w.state) ? w.state : IDLE_STATES.has(w.state) ? 'idle' : 'running') as SessionState,
    since: secToMs(w.updated_at),
    started_at: secToMsOrNull(w.started_at),
    cwd: w.cwd ?? '',
    ...(w.own && w.archived ? { archived: true } : {}),
  };
}
