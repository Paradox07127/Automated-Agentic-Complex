// Desktop floating-card stack model. Pure data and ordering rules.
import type { DesktopStackCard } from '../../bridge/protocol';
import type { StackCard as DomainStackCard } from '../../domain';
import { approvalView, isApprovalCard, type ApprovalStackItem } from '../../features/approval/approvalView';

export type { DesktopStackCard } from '../../bridge/protocol';

/** The domain cards and the notices native raises itself (电脑操作, 语音提示, 角色加载). */
export type StackCard = DomainStackCard | DesktopStackCard;

export type Priority = 0 | 1 | 2 | 3;

/** A broker approval or a role approval; native's own notices never are. */
export function isStackApproval(c: StackCard): c is ApprovalStackItem {
  return (c.kind === 'approval' || c.kind === 'question') && isApprovalCard(c);
}

/** A broker or role approval the policy judged dangerous. */
const isDangerous = (c: StackCard) => isStackApproval(c) && approvalView(c).dangerous;

/**
 * P0 safety, P1 decision, P2 notification, P3 hint.
 * 电脑操作 is P0 (its 停止 must stay reachable); 角色加载 P2; 语音提示, 屏幕识读, 提醒 and 简报 P3.
 */
export function priorityOf(c: StackCard): Priority {
  if (isStackApproval(c)) return isDangerous(c) ? 0 : 1;
  switch (c.kind) {
    case 'question':
    case 'review':
      return 1;
    case 'notice':
      if (c.variant === 'computer') return 0;
      return c.variant === 'reminder' || c.variant === 'look' || c.variant === 'brief' || c.variant === 'voice' ? 3 : 2;
    default:
      return 2;
  }
}
