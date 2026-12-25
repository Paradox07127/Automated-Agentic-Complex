// Work entities: tasks, pending items, sessions. All times are epoch milliseconds.
import type { PendingKind, SessionState, StepStatus } from './states';
import type { CwdFrom, DispatchSource, WireApproval, WireWork } from './wire';

/** One step in a task's step list (task detail timeline, plan progress, overview running rows). */
export interface PlanStep {
  text: string;
  status: StepStatus;
  /** When this step started; drives the stall readout. agentd plan steps have none, so the adapter gives null. */
  since: number | null;
  /** Short result line, e.g. "git log，142 条". */
  detail?: string;
}

/** `/feed plan`. */
export interface Plan {
  revision: number;
  steps: PlanStep[];
  run_id?: string;
  title?: string;
  status?: string;
  at?: number;
}

/** One piece of her work (`/work`): a job, a chat's file task, or what a coding engine does for her. */
export interface Task extends Omit<WireWork, 'files'> {
  files: Artifact[];
  /** The live plan's steps; empty until the feed names some. */
  steps: PlanStep[];
  /** The tool its run is calling now. */
  tool?: string;
}

interface PendingBase {
  id: string;
  kind: PendingKind;
  /** The work it names; null when only its run or its session says whose it is. */
  task_id: string | null;
  title: string;
  /** "Codex · 修 HostLink 断线重连" style origin line. */
  source: string;
  /** When the item started waiting. */
  since: number;
  resolved?: boolean;
}

/** `/approvals` card (sessions/approvals.py). */
export interface Approval extends PendingBase {
  kind: 'approval';
  generation: number;
  approval_kind: 'tool' | 'dispatch';
  /** What the card asks, in words; absent: the tool's name says it. */
  asks?: string;
  /** What of hers asks: a turn or a job; null for a coding session, a dispatch or an outside program. */
  work: WireApproval['work'];
  /** Backend `source` (claude, codex, agentd …). */
  agent: string;
  display_session: string | null;
  session_id: string;
  tool: string;
  cmd?: string;
  content_preview?: string;
  /** agentd sent only the head of the content; `content_len` is its full length in characters. */
  content_truncated?: boolean;
  content_len?: number;
  summary_truncated?: boolean;
  orig_len?: number;
  cwd: string | null;
  dangerous: boolean;
  danger_rule?: string;
  /** The turn trace the card was opened in; absent when it was opened outside a turn. */
  trace_id?: string;
  options: Array<'allow' | 'allow_session' | 'deny'>;
  session_scope: { kind: string; detail: string } | null;
  dispatch: ApprovalDispatch | null;
  status: 'pending' | 'decided' | 'consumed' | 'expired' | 'cancelled' | 'abandoned';
  /** Null: the card waits until it is answered. */
  seconds_left: number | null;
  /** When the card list was read (epoch ms); `seconds_left` is relative to it. */
  fetched_at: number;
  /** Backend allows "allow for this session". */
  scope_ok?: boolean;
}

/** Dispatch card payload (character_agent/job_runner.py). */
export interface ApprovalDispatch {
  target: string;
  cwd: string;
  source: DispatchSource;
  utterance: string | null;
  modes: string[];
  mode: string;
  /** A yes is for this work only. */
  once: boolean;
  cwd_from: CwdFrom | null;
  /** Only on a dispatch she proposed. */
  title?: string;
}

/** One question of an interaction card (interactions.py ASK_TOOL). */
interface QuestionItem {
  id: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
}

/** `/agent/interactions` request. `title` is the first question's text. */
export interface Question extends PendingBase {
  kind: 'question';
  revision: number;
  /** At least one: agentd refuses an ask without questions. */
  questions: QuestionItem[];
  run_id: string;
  job_id: string | null;
  generation: number;
  conversation_id: string | null;
  /** The answers agentd keeps while she cannot go on with them, and the code of why. */
  stuck?: { answers: Record<string, string[]>; error: string };
}

export type PendingItem = Approval | Question;

export interface Artifact {
  /** Last segment of `path`. */
  name: string;
  /** The run that wrote it, an earlier one when the last wrote none. */
  run_id: string;
  path: string;
  absolute_path: string;
  version: number;
  /** The user opened it at least once. */
  opened: boolean;
}

/** Coding or external session (`/sessions`). */
export interface Session {
  /** `own:<12hex>` for an own session, else display_session. */
  id: string;
  kind: 'code' | 'ext';
  own: boolean;
  /** claude, codex … */
  target: string;
  display_session: string | null;
  agent: string;
  title: string;
  state: SessionState;
  /** Last progress. */
  since: number;
  /** Null for an external session: agentd does not know when it started. */
  started_at: number | null;
  cwd: string;
  /** An own session put away from its ⋯ menu; agentd refuses messages to it. */
  archived?: boolean;
}
