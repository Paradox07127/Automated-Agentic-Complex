import type { ReactNode } from 'react';
import styles from './SnsHead.module.css';

/** 好友沟通的标题带（.c-hd）：深灰板加浅色细边、上两角圆，左端斜纹，名字和一行灰字，右侧灰块（斜切引头、点阵、人形图标）和浅色端板，端板上是黑色圆钮（放菜单）；带下挂品红、黄、青三段线。没有游戏贴图时只有板、字和三段线。 */
export interface SnsHeadProps {
  /** 名字（话题名） */
  title: string;
  /** 名字后的一行灰字 */
  meta?: string;
  /** 端板上的圆钮，一般是 MoreMenu */
  menu?: ReactNode;
}

export function SnsHead({ title, meta, menu }: SnsHeadProps) {
  return (
    <div className={styles.hd} data-stub="SnsHead" data-depth="">
      <i className={styles.hatch} aria-hidden="true" />
      <b className={styles.name} title={title}>
        {title}
      </b>
      {meta && <small className={styles.meta}>{meta}</small>}
      <span className={styles.obj} aria-hidden="true">
        <i className={styles.lead} />
        <i className={styles.bar} />
        <i className={styles.dot} />
        <i className={styles.ppl} />
      </span>
      <span className={styles.tex}>
        <i className={styles.mk} data-at="t" aria-hidden="true" />
        <i className={styles.mk} data-at="b" aria-hidden="true" />
        {menu && <span className={styles.key}>{menu}</span>}
      </span>
      <span className={styles.rgb} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}
