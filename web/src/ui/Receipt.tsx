import type { ReactNode } from 'react';
import { Icon } from './Icon';
import styles from './Receipt.module.css';

export interface ReceiptProps {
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
