// The desktop bubble's cards: agentd's (`GET /stack`, feed `stack`) merged with the shell's own by the page (bridge/stackWatch.ts).
import type { TaskKey } from './ids';
import type { Approval, Question } from './work';

interface CardBase {
  id: string;
  /** When the card arrived (epoch ms on the stack clock). */
  at: number;
  /** Folded into the queue bar; still counted as waiting. */
  collapsed?: boolean;
}

/** `done` / `brief` come from feed announces;
 *  `usage` is the day's first crossing of 80% of the cost cap or the token cap, whichever comes first. */
type NoticeVariant = 'reminder' | 'look' | 'done' | 'brief' | 'usage';

export type StackCard =
  | (CardBase & { kind: 'approval'; item: Approval })
  /** A role approval: every question is answered 允许 or 拒绝. */
  | (CardBase & { kind: 'question'; item: Question })
  | (CardBase & { kind: 'error'; task_id: string; title: string; reason: string })
  | (CardBase & {
      kind: 'notice';
      variant: NoticeVariant;
      title: string;
      body?: string;
      task_id?: TaskKey | null;
      /** `reminder`: the commitment its 延后 and 完成 post to. */
      commitment_id?: string;
      /** `reminder` due card: every commitment it stands for. */
      commitment_revisions?: Record<string, number>;
    });
