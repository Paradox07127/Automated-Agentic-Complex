import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { stateVisual, type VisualStateKey } from '../../domain';
import { IconBtn, StatusTag } from '../../ui';
import { StatusLamp } from '../../ui/game/StatusLamp';
import type { Priority } from './model';
import styles from './HudCard.module.css';

export interface HudCardProps {
  /** 标题，一行；不给时不画头行（正文自带标题） */
  title?: string;
  /** 状态：形状和颜色从 stateVisual 取；失败、注意类的 P2 卡左竖线用橙色；没有眉标时画在标题前 */
  state?: VisualStateKey;
  /** 读屏名称，默认用标题 */
  label?: string;
  /** 头行右侧元信息，例如剩余时间 */
  meta?: ReactNode;
  /** 手动关闭 */
  onClose?: () => void;
  /** 按钮行 */
  footer?: ReactNode;
  children?: ReactNode;
  /** 英文眉标（装饰，读屏跳过），后面自动接「// 优先级编号」 */
  eyebrow?: string;
  /** 优先级：左竖线配色和眉标编号，默认 2 */
  priority?: Priority;
  alarm?: boolean;
}

/** States that ask the user to act keep the yellow block; any other state is a lamp. */
const ASKS = new Set<VisualStateKey>(['awaiting_approval', 'awaiting_input', 'waiting_user', 'needs_review']);

export function HudCard({ title, state, label, meta, onClose, footer, children, eyebrow, priority = 2, alarm }: HudCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <section
      className={styles.card}
      data-tone={state && stateVisual(state).tone}
      data-prio={priority}
      data-alarm={alarm || undefined}
      data-look={alarm ? 'fail' : undefined}
      data-theme={alarm ? 'dark' : undefined}
      role="status"
      aria-label={label ?? title}
      tabIndex={0}
    >
      <span className={styles.sline} aria-hidden="true" />
      <span className={styles.pbar} aria-hidden="true" />
      {title != null && (
        <header className={styles.hd}>
          <span className={styles.art} data-art-slot="card-head" aria-hidden="true" />
          {alarm && (
            <span className={styles.tri} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          {!alarm && eyebrow && (
            <span className={styles.eyebrow} lang="en" aria-hidden="true">
              {eyebrow} // 0{priority + 1}
            </span>
          )}
          {!alarm && !eyebrow && state && (ASKS.has(state) ? <StatusTag state={state} iconOnly /> : <StatusLamp state={state} />)}
          <h3 className={styles.tt} title={title}>
            {title}
          </h3>
          {meta != null && <span className={styles.meta}>{meta}</span>}
          {onClose && (
            <span className={styles.x}>
              <IconBtn icon="close" size="sm" label={t('common:actions.close')} onClick={onClose} />
            </span>
          )}
        </header>
      )}
      {(children != null || footer) && (
        <div className={styles.bd}>
          {children}
          {footer && <div className={styles.ft}>{footer}</div>}
        </div>
      )}
    </section>
  );
}
