// Desktop floating-card stack model. Pure data.
import type { DesktopStackCard } from '../../bridge/protocol';
import type { StackCard as DomainStackCard } from '../../domain';
import { isApprovalCard, type ApprovalStackItem } from '../../features/approval';

export type { DesktopStackCard } from '../../bridge/protocol';

/** The domain cards and the notices native raises itself (电脑操作, 语音提示, 角色加载). */
export type StackCard = DomainStackCard | DesktopStackCard;

/** A broker approval or a role approval; native's own notices never are. */
export function isStackApproval(c: StackCard): c is ApprovalStackItem {
  return (c.kind === 'approval' || c.kind === 'question') && isApprovalCard(c);
}
