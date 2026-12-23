import type { ReactNode } from 'react';
import { Missing } from './Missing';
import styles from './KV.module.css';

interface KVItem {
  key: ReactNode;
  /** null：该有而没有，写「没有提供」；不给：这一行只有 end 里的控件 */
  value?: ReactNode;
  /** 值本来就没有时写的词（未设置、不需要）；不给则按后台没提供 */
  missing?: string;
  mono?: boolean;
  /** 行尾的标记或控件 */
  end?: ReactNode;
}

export interface KVProps {
  items: KVItem[];
  /** rows：一项一条，名称在左、值在右；cells：几格并排，名称在值上面（角色总览的短值） */
  look?: 'rows' | 'cells';
  dim?: boolean;
}

export function KV({ items, look = 'rows', dim }: KVProps) {
  const list = (
    // The bars stay dark in the light theme, so what they hold takes the dark colours.
    <dl className={styles[look]} data-stub="KV" data-theme={look === 'rows' ? 'dark' : undefined} data-look={look} data-dim={dim || undefined}>
      {items.map(({ key, value, missing, mono, end }, i) => {
        const text = typeof value === 'string' || typeof value === 'number';
        const title = look === 'cells' && text ? String(value) : undefined;
        return (
          // Keys may repeat (two entries on one page).
          <div key={typeof key === 'string' ? `${key}-${i}` : i} data-long={(title && title.length > SHARE_CHARS / items.length) || undefined}>
            <dt title={look === 'cells' && typeof key === 'string' ? key : undefined}>{key}</dt>
            {value === null ? (
              <dd>{missing != null ? <Missing why="na" reason={missing} /> : <Missing why="unsupported" />}</dd>
            ) : (
              value !== undefined && (
                <dd title={title} data-mono={mono || undefined} data-text={text || undefined}>
                  {value}
                </dd>
              )
            )}
            {end != null && <dd data-end="">{end}</dd>}
          </div>
        );
      })}
    </dl>
  );
  return look === 'cells' ? <div className={styles.box}>{list}</div> : list;
}

/** The cells share about 300 px and a 14 px CJK character is 14 px wide: a value up to this many characters over the cell count fits its equal share. */
const SHARE_CHARS = 20;
