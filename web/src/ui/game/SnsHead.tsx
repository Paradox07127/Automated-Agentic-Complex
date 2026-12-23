import type { ReactNode } from 'react';
import styles from './SnsHead.module.css';

/** 好友沟通的标题带（.c-hd） */
export interface SnsHeadProps {
  title: string;
  meta: string;
  menu: ReactNode;
}

export function SnsHead({ title, meta, menu }: SnsHeadProps) {
  return (
    <div className={styles.hd} data-stub="SnsHead">
      <i className={styles.hatch} aria-hidden="true" />
      <b className={styles.name} title={title}>
        {title}
      </b>
      <small className={styles.meta}>{meta}</small>
      <span className={styles.obj} aria-hidden="true">
        <i className={styles.lead} />
        <i className={styles.bar} />
        <i className={styles.dot} />
        <i className={styles.ppl} />
      </span>
      <span className={styles.tex}>
        <i className={styles.mk} data-at="t" aria-hidden="true" />
        <i className={styles.mk} data-at="b" aria-hidden="true" />
        <span className={styles.key}>{menu}</span>
      </span>
      <span className={styles.rgb} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}
