import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconBtn } from '../../ui';
import frame from './CardFrame.module.css';
import styles from './HudCard.module.css';

interface HudCardProps {
  cardId: string;
  /** 标题，一行 */
  title: string;
  /** 读屏名称 */
  label: string;
  /** 头行右侧元信息，例如剩余时间 */
  meta?: ReactNode;
  /** 手动关闭 */
  onClose?: () => void;
  /** 按钮行 */
  footer?: ReactNode;
  children?: ReactNode;
}

export function HudCard({ cardId, title, label, meta, onClose, footer, children }: HudCardProps) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  return (
    <div className={frame.frame} data-card-id={cardId}>
      <section className={styles.card} role="status" aria-label={label} tabIndex={0}>
        <header className={styles.hd}>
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
        <div className={styles.bd}>
          {children}
          {footer && <div className={styles.ft}>{footer}</div>}
        </div>
      </section>
    </div>
  );
}
