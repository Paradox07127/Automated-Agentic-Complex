// agentd shapes the overview reads that domain/wire does not declare yet. Times are epoch seconds unless typed ISO.
import type { WireApproval, WireDelivery, WireInteraction, WireLedgerTask, WireObservation, WireTaskRow } from '../../domain';

/** personal/commitments.py COLUMNS; GET /commitments → {commitments}. */
export interface WireCommitment {
  id: string;
  text: string;
  /** null while a trigger reminder waits for its event. */
  due_at: number | null;
  state: 'armed' | 'triggered' | 'fulfilled' | 'missed' | 'cancelled';
  created_at: number;
  created_line: string | null;
  delivered_line: string | null;
  updated_at: number;
  revision: number;
  /** null: once; daily or weekdays: re-armed at its next time after it is due. */
  repeat: 'daily' | 'weekdays' | null;
  /** A snoozed repeating reminder's series time, which due_at no longer holds; null: not snoozed. */
  series_at: number | null;
  /** null: timed; otherwise armed with due_at null until it fires, missed after 24 h unfired. */
  trigger:
    | { kind: 'session_done'; agent: 'claude' | 'codex' | null; session_id?: string }
    | { kind: 'approval_waiting'; minutes: number }
    | null;
  /** When its card was first on screen since it last came due; null: not yet. */
  seen_at: number | null;
  /** When the user completed, cancelled or snoozed what last came due; null: not yet. */
  handled_at: number | null;
}

/** api/handler.py `_agent_snapshot`, GET /agent/snapshot: each part is that route's body, null when it answered 503. */
export interface WireAgentSnapshot {
  interactions: { requests: WireInteraction[] } | null;
  tasks: { tasks: WireLedgerTask[] } | null;
  personal_tasks: { tasks: WireTaskRow[] } | null;
  deliveries: { deliveries: WireDelivery[] } | null;
  commitments: { commitments: WireCommitment[] } | null;
  approvals: { approvals: WireApproval[] } | null;
}

/** api/handler.py `_state`, GET /state: the keys the overview reads. */
export interface WireState {
  character: string | null;
  observation: WireObservation;
}
