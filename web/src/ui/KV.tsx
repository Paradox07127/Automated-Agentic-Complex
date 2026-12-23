import type { ReactNode } from 'react';
import { Missing } from './Missing';
import styles from './KV.module.css';

interface KVItem {
  key: string;
  value: ReactNode | null;
  /** 值本来就没有时写的词（未设置、不需要）；不给则按后台没提供 */
  missing?: string;
  mono?: boolean;
}

export interface KVProps {
  items: KVItem[];
  look?: 'list' | 'row' | 'pop';
}

export function KV({ items, look = 'list' }: KVProps) {
  const row = look !== 'list';
  return (
    <dl className={styles.kv} data-stub="KV" data-look={look}>
      {items.map((it) => (
        <div key={it.key} className={styles.row} data-depth={row ? '' : undefined}>
          <dt className={styles.key}>{it.key}</dt>
          {it.value == null ? (
            <dd className={styles.value}>
              {it.missing != null ? <Missing why="na" reason={it.missing} /> : <Missing why="unsupported" />}
            </dd>
          ) : (
            <dd className={styles.value} data-mono={it.mono || undefined} data-pill={(look === 'row' && (typeof it.value === 'string' || typeof it.value === 'number')) || undefined}>
              {it.value}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}
