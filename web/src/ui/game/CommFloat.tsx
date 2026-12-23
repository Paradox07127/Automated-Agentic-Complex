import type { HTMLAttributes, ReactNode, Ref } from 'react';
import styles from './CommFloat.module.css';

/** 场景通讯浮窗（.d-comm） */
export interface CommFloatProps extends Pick<HTMLAttributes<HTMLElement>, 'onMouseEnter' | 'onMouseLeave' | 'onChange' | 'role'> {
  name: string;
  speaking?: boolean;
  close?: ReactNode;
  children: ReactNode;
  /** 白线下的底栏；不给时没有白线 */
  foot?: ReactNode;
  wide?: boolean;
  g?: { head: string; body: string };
  ref?: Ref<HTMLElement>;
  'aria-label'?: string;
  [data: `data-${string}`]: string | undefined;
}

export function CommFloat({ name, speaking = false, close, children, foot, wide, g, ref, ...rest }: CommFloatProps) {
  return (
    <section ref={ref} className={styles.win} data-stub="CommFloat" data-wide={wide || undefined} data-theme="dark" data-depth="" {...rest}>
      <div className={styles.hd} data-g={g?.head} data-drag="">
        <span className={styles.name} title={name}>
          {name}
        </span>
        <i className={styles.radio} data-speaking={speaking || undefined} aria-hidden="true" />
      </div>
      <div className={styles.bd} data-g={g?.body}>
        {children}
      </div>
      {foot && (
        <>
          <i className={styles.sep} aria-hidden="true" />
          <div className={styles.ft}>{foot}</div>
        </>
      )}
      {/* Half of the key is outside the window's own region: without its own, a click there goes to the app below. */}
      {close && (
        <span className={styles.cls} data-region="">
          {close}
        </span>
      )}
    </section>
  );
}
