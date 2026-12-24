import type { PendingKind } from './states';
import { isUrgent } from './time';
import type { PendingItem } from './work';

/** Fields `sortPending` reads; `seconds_left` null or absent means no deadline. */
export interface PendingSortable {
  dangerous?: boolean;
  seconds_left?: number | null;
  kind?: PendingKind;
  /** A question with `interaction_kind` approval is an exact-call approval. */
  interaction_kind?: 'question' | 'approval';
  /** When the item started waiting (epoch ms). */
  since: number;
}

const KIND_RANK: Record<PendingKind, number> = { approval: 0, question: 1 };

function pendingKind(x: Pick<PendingSortable, 'kind' | 'interaction_kind'>): PendingKind | undefined {
  return x.kind === 'question' && x.interaction_kind === 'approval' ? 'approval' : x.kind;
}

function remaining(x: PendingSortable): number {
  return x.seconds_left == null ? Number.POSITIVE_INFINITY : x.seconds_left;
}

/** An approval that can still be decided and is about to time out. */
function urgentApproval(x: PendingSortable): boolean {
  return pendingKind(x) === 'approval' && isUrgent(x.seconds_left) && remaining(x) > 0;
}

function rank(x: PendingSortable): number {
  const kind = pendingKind(x);
  return kind == null ? KIND_RANK.question + 1 : KIND_RANK[kind];
}

export function sortPending<T extends PendingSortable>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      Number(urgentApproval(b)) - Number(urgentApproval(a)) ||
      Number(!!b.dangerous) - Number(!!a.dangerous) ||
      remaining(a) - remaining(b) ||
      rank(a) - rank(b) ||
      a.since - b.since,
  );
}

/** Names an item as it stands: a question she could not go on with comes back under its id. */
export const versionOf = (p: PendingItem): string => `${p.id}:${p.generation}`;
