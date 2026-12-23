import type { CSSProperties, ReactNode } from 'react';
import styles from './Facts.module.css';

/** A text's width in ems: a CJK or full-width character one, a space 0.3, anything else 0.62, each with the 0.02 em letter spacing. */
const ems = (text: string) => [...text].reduce((w, c) => w + 0.02 + (/[⺀-鿿豈-﫿＀-￯]/.test(c) ? 1 : c === ' ' ? 0.3 : 0.62), 0);

/** 角色名（游戏 CharInfo 名字栏 .cr-name h4） */
export interface FactNameProps {
  name: string;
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

/** 两列键值（.cr-kv） */
export interface FactPairsProps {
  items: Array<{ key: string; value: ReactNode; num?: boolean }>;
}

export function FactPairs({ items }: FactPairsProps) {
  return (
    <div className={styles.box} data-stub="FactPairs">
      <dl className={styles.pairs}>
        {items.map((it) => (
          <div key={it.key}>
            <dt>{it.key}</dt>
            <dd className={it.num ? 'num' : undefined} data-num={it.num || undefined} title={typeof it.value === 'string' ? it.value : undefined}>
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

/** 档案格（.cr-file） */
export interface FactCellsProps {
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
