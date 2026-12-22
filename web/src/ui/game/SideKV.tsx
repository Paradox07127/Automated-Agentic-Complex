import type { ReactNode } from 'react';
import styles from './SideKV.module.css';

/**
 * 详情栏里的细线键值（功能详情的 .t-need / .fc-ent / .t-facts）：键在左定宽灰字、值在右，行与行之间一道细线。
 * need：12.5 px、行距 7、每行上面一道线（需要 / 带动）；place：12.5 px、键 76 宽中粗、行距 3、每行下面一道淡线（出现在）；
 * facts：12 px、行距 5、上面一道线、每行下面一道淡线（权限和花费）。
 */
export interface SideKVProps {
  /** 各行，按顺序 */
  items: Array<{ key: string; value: ReactNode }>;
  /** 哪一种，见上 */
  look: 'need' | 'place' | 'facts';
  /** 整块压暗（功能关着时的「开启后出现在」） */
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
