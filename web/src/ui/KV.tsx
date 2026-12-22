import type { ReactNode } from 'react';
import { Missing } from './Missing';
import styles from './KV.module.css';

/** 一条键值；value 为 null 或 undefined 时显示「—」加「后台服务暂未提供」，给了 missing 则只写这个词。 */
interface KVItem {
  key: string;
  value: ReactNode | null;
  /** 值本来就没有时写的词（未设置、不需要）；不给则按后台没提供 */
  missing?: string;
  /** 值用等宽字（命令、路径、id） */
  mono?: boolean;
}

/** 键值列表：键 12/text-2，值 13/text-1，值可以用等宽字；缺数据显示「—」。
 *  row 款（.g-kv）：每条一行 34 高的深色条，键在左、下面一小段条码，值靠右（文字值放进半透明胶囊，控件原样放）。 */
export interface KVProps {
  /** 各行，按顺序显示 */
  items: KVItem[];
  /** list：紧排的列表（默认）；row：每条一行深色条，值在胶囊里；pop：弹窗浅底上每条一行 8 % 黑条，值是纯文字 */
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
