import type { ReactNode } from 'react';
import styles from './CardFrame.module.css';

export function CardFrame({ cardId, children }: { cardId: string; children: ReactNode }) {
  return <div className={styles.frame} data-card-id={cardId}>{children}</div>;
}
