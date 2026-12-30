import type { CSSProperties } from 'react';
import { Icon } from '../Icon';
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
        <Icon name="character" size={46} />
        {name}
        {code && <small className={styles.code}>{code}</small>}
      </h2>
    </div>
  );
}
