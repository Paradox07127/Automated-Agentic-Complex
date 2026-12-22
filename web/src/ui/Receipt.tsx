import type { ReactNode } from 'react';
import { Icon } from './Icon';
import styles from './Receipt.module.css';

/** 完成回执：一行「✓ 已批准」，替换掉处理完的操作，绿勾。 */
export interface ReceiptProps {
  /** 回执文字，如「已批准」「已回答：周五」 */
  children: ReactNode;
}

export function Receipt({ children }: ReceiptProps) {
  return (
    <p className={styles.receipt} data-stub="Receipt" data-tone="ok" role="status">
      <span className={styles.mark} data-mark="check" aria-hidden="true">
        <Icon name="check" size={14} />
      </span>
      <span className={styles.text}>{children}</span>
    </p>
  );
}
