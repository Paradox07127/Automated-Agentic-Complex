import type { CSSProperties, ReactNode } from 'react';
import styles from './Facts.module.css';

/** A text's width in ems: a CJK or full-width character one, a space 0.3, anything else 0.62, each with the 0.02 em letter spacing. */
const ems = (text: string) => [...text].reduce((w, c) => w + 0.02 + (/[⺀-鿿豈-﫿＀-￯]/.test(c) ? 1 : c === ' ' ? 0.3 : 0.62), 0);

/** 角色名（游戏 CharInfo 名字栏 .cr-name h4）：46 px 干员图标、44 px 细体名字、名字后底部对齐的拉丁代号；名字长时字号缩到一行放下，最小一档换行。 */
export interface FactNameProps {
  /** 名字 */
  name: string;
  /** 拉丁代号，名字后的小号字 */
  code?: string | undefined;
}

export function FactName({ name, code }: FactNameProps) {
  return (
    <div className={styles.nameBox} data-stub="FactName" style={{ '--fn-len': ems(name).toFixed(2) } as CSSProperties}>
      <h2 className={styles.name}>
        {name}
        {code && <small className={styles.code}>{code}</small>}
      </h2>
    </div>
  );
}

/** 状态方签（.cr-st）：一排 22 高的方角签，放不下时换行，单个太长时省略号；on 深底黄字（她此刻在哪），其余白 62 % 底、深灰字。 */
export interface FactTagsProps {
  /** 各签，按顺序 */
  items: Array<{ label: string; on?: boolean; title?: string }>;
}

export function FactTags({ items }: FactTagsProps) {
  return (
    <div className={styles.tags} data-stub="FactTags">
      {items.map((it) => (
        <span key={it.label} data-on={it.on || undefined} title={it.title ?? it.label}>
          {it.label}
        </span>
      ))}
    </div>
  );
}

/** 两列键值（.cr-kv）：键在左、值靠右加粗，每条下面一道细线；num 的值用数字字体、粗体。窄于 280 px 时排成一列。 */
export interface FactPairsProps {
  /** 各条，按行从左到右排成两列；title 默认是文字值本身，放不下时悬停看全文 */
  items: Array<{ key: string; value: ReactNode; num?: boolean; title?: string }>;
}

export function FactPairs({ items }: FactPairsProps) {
  return (
    <div className={styles.box} data-stub="FactPairs">
      <dl className={styles.pairs}>
        {items.map((it) => (
          <div key={it.key}>
            <dt>{it.key}</dt>
            <dd className={it.num ? 'num' : undefined} data-num={it.num || undefined} title={it.title ?? (typeof it.value === 'string' ? it.value : undefined)}>
              {it.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** The cells share about 300 px and a 14 px CJK character is 14 px wide: a value up to this many characters over the cell count fits its equal share. */
const SHARE_CHARS = 20;

/** 档案格（.cr-file）：一行几格，小标签在上、值在下居中，格间一道竖细线；长的值占它要的宽，放不下时省略号、悬停看全文。窄于 260 px 时每行两格。 */
export interface FactCellsProps {
  /** 各格，按顺序 */
  items: Array<{ label: string; value: string }>;
}

export function FactCells({ items }: FactCellsProps) {
  return (
    <div className={styles.box} data-stub="FactCells">
      <ul className={styles.cells}>
        {items.map((it) => (
          <li key={it.label} data-long={it.value.length > SHARE_CHARS / items.length || undefined}>
            <small title={it.label}>{it.label}</small>
            <b title={it.value}>{it.value}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
