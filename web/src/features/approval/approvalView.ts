import type { StackCard } from '../../domain';
import type { DesktopStackCard } from '../../bridge/protocol';

export type Verdict = 'allow' | 'allow_session' | 'deny';

export type ApprovalStackItem = Extract<StackCard, { kind: 'approval' }>;

/** What waits for the user in her bubble: an approval, or a question of hers. */
export const isAskCard = (card: StackCard | DesktopStackCard) => card.kind === 'approval' || card.kind === 'question';
