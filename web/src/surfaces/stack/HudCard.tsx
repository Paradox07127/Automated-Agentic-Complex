import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { stateVisual, type VisualStateKey } from '../../domain';
import { IconBtn } from '../../ui';
import type { Priority } from './model';
import styles from './HudCard.module.css';

export interface HudCardProps {
  /** 标题，一行；不给时不画头行（正文自带标题） */
  title?: string;
  /** 状态：色调从 stateVisual 取；失败、注意类的 P2 卡左竖线用橙色 */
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
}

export function HudCard({ title, state, label, meta, onClose, footer, children, eyebrow, priority = 2 }: HudCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <section
      className={styles.card}
      data-tone={state && stateVisual(state).tone}
      data-prio={priority}
      role="status"
      aria-label={label ?? title}
      tabIndex={0}
    >
      <span className={styles.sline} aria-hidden="true" />
      <span className={styles.pbar} aria-hidden="true" />
      {title != null && (
        <header className={styles.hd}>
          <span className={styles.art} data-art-slot="card-head" aria-hidden="true" />
          {eyebrow && (
            <span className={styles.eyebrow} lang="en" aria-hidden="true">
              {eyebrow} // 0{priority + 1}
            </span>
          )}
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
