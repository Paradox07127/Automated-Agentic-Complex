import type { ReactNode } from 'react';
import styles from './SideKV.module.css';

/** 详情栏里的细线键值（功能详情的 .t-need / .fc-ent / .t-facts） */
export interface SideKVProps {
  items: Array<{ key: string; value: ReactNode }>;
  look: 'need' | 'place' | 'facts';
  dim?: boolean;
}

export function SideKV({ items, look, dim }: SideKVProps) {
  return (
    <dl className={styles.kv} data-stub="SideKV" data-look={look} data-dim={dim || undefined}>
      {items.map((it, i) => (
        // Keys may repeat (two entries on one page).
        <div key={`${i}-${it.key}`} className={styles.row}>
          <dt className={styles.key}>{it.key}</dt>
          <dd className={styles.value}>{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}
