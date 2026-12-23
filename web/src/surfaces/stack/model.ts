// Desktop floating-card stack model. Pure data.
import type { DesktopStackCard } from '../../bridge/protocol';
import type { StackCard as DomainStackCard } from '../../domain';

export type { DesktopStackCard } from '../../bridge/protocol';

/** The domain cards and the notices native raises itself (电脑操作, 语音提示, 角色加载). */
export type StackCard = DomainStackCard | DesktopStackCard;
