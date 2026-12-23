// Desktop floating-card stack data. The shell pushes `StackPayload` through `bridge.stack.onCards`;
// it converts times to epoch ms before pushing, and review / delivery cards carry the delivery's revision and generation.
import type { NavTarget } from '../shell/nav';
import type { CanonicalTaskId, TaskKey } from './ids';
import type { VerificationSource } from './states';
import type { Approval, Delivery, Question, Review } from './work';

/** A coding task waiting for review (`GET /tasks` needs_review, target ≠ character). It has no delivery: native settles it at `/tasks/:id/accept|reject`. */
interface CodingReview {
  id: string;
  kind: 'review';
  task_id: CanonicalTaskId;
  title: string;
  /** "Codex · 修 HostLink 断线重连" style origin line. */
  source: string;
  since: number;
  cwd: string | null;
  verification_source: VerificationSource;
}

/** Receipt after a decision, including one taken elsewhere ("已在终端批准 · hh:mm"). */
export interface ApprovalOutcome {
  kind: 'approved' | 'denied' | 'expired' | 'failed' | 'elsewhere';
  at: number;
  text?: string;
}

interface CardBase {
  id: string;
  /** When the card arrived (epoch ms on the stack clock). */
  at: number;
  /** Folded into the queue bar; still counted as waiting. */
  collapsed?: boolean;
  /** In-place receipt shown for a moment before the card leaves (「已回答：包含」). */
  receipt?: string;
}

/** `done` / `brief` come from feed announces; `resume` follows a role-approval answer that agentd saved with `resume_required`;
 *  `usage` is the day's first crossing of 80% of the cost cap or the token cap, whichever comes first. */
export type NoticeVariant = 'reminder' | 'look' | 'done' | 'brief' | 'resume' | 'usage';

export type StackCard =
  | (CardBase & {
      kind: 'approval';
      item: Approval;
      outcome?: ApprovalOutcome | null;
      /** [会话 ↗] opens the task, or jumps to the terminal for external sessions. */
      session: 'task' | 'terminal';
      /** The task [会话 ↗] opens: approvals carry none, so it comes from the approval's own session. */
      task_id?: TaskKey | null;
    })
  /** `item.interaction_kind === 'approval'` is a role approval: every question is answered 允许 or 拒绝. */
  | (CardBase & { kind: 'question'; item: Question; outcome?: ApprovalOutcome | null })
  | (CardBase & { kind: 'review'; source: 'delivery'; item: Review; delivery: Delivery; summary: string; lifeS: number; lifeTotalS: number })
  | (CardBase & { kind: 'review'; source: 'coding'; item: CodingReview; summary: string })
  | (CardBase & { kind: 'delivery'; delivery: Delivery; title: string; summary: string; lifeS: number; lifeTotalS: number })
  | (CardBase & { kind: 'error'; task_id: string; title: string; reason: string })
  | (CardBase & {
      kind: 'notice';
      variant: NoticeVariant;
      title: string;
      body?: string;
      /** `resume`: the task 打开任务 opens. */
      task_id?: TaskKey | null;
      /** `reminder`: the commitment its 延后 and 完成 post to. */
      commitment_id?: string;
      /** `reminder` due card: every commitment it stands for. */
      commitment_revisions?: Record<string, number>;
      /** `reminder` due card: one of them comes again by itself, daily or on weekdays. */
      repeats?: boolean;
    });

/** History row: the original card, so a click can bring it back. */
export interface StackHistoryEntry {
  id: string;
  at: number;
  title: string;
  card: StackCard;
}

/** Card set the stack receives; `now` aligns the stack clock with the data. */
export interface StackPayload {
  now: number;
  cards: StackCard[];
  history: StackHistoryEntry[];
  /** Native asks to show the waiting cards (「去处理」); absent keeps the tab the user chose. */
  tab?: 'now';
}

/** The delivery a review card decides on, as the accept / reject request names it. */
interface DeliveryRef {
  task_id: string;
  delivery_id: string;
  expected_revision: number;
  generation: number;
}

/** What a card can ask the desktop panels to do; useStackActions carries each one out through the bridge.
 *  `confirmed` on a decide or answer: set only by the second click of a dangerous 批准 (确认批准). */
export type CardAction =
  | { type: 'decide'; id: string; decision: 'allow' | 'deny' | 'allow_session'; generation: number; mode?: string; confirmed?: true }
  | { type: 'answer'; id: string; expected_version: number; answers: Record<string, string[]>; text: string; confirmed?: true }
  | { type: 'cancel-question'; id: string; expected_version: number }
  | ({ type: 'accept'; id: string } & DeliveryRef)
  | ({ type: 'reject'; id: string; note: string } & DeliveryRef)
  | { type: 'collapse'; id: string }
  | { type: 'dismiss'; id: string }
  | { type: 'archive'; id: string }
  /** 下载 or 重试 on the voice hint's recognition model card. */
  | { type: 'download'; id: string }
  | { type: 'snooze'; id: string; commitments: string[]; minutes: 5 | 15 | 60 }
  | { type: 'complete'; id: string; commitment: string }
  /** Opens the main window at a target (shell/nav.ts). */
  | { type: 'open'; to: NavTarget; message: string }
  | { type: 'jump-terminal'; sessionId: string }
  /** A session card: its own session in the main window's session panel, an external one in its terminal. */
  | { type: 'open-session'; sessionId: string; title: string }
  | { type: 'copy'; text: string }
  | { type: 'reveal'; path: string }
  | { type: 'run-in-terminal'; command: string };

export type Act = (a: CardAction) => void;
