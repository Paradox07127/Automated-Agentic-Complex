import type { HTMLAttributes, ReactNode, Ref } from 'react';
import styles from './CommFloat.module.css';

/**
 * 场景通讯浮窗（.d-comm）：深色 90% 窗、1 px 白边、四角圆角；标题带左端是名字（拖动窗口），右端青色点阵块和对讲机图标；
 * 下面是消息（30 px 圆头像、13 px 九宫格气泡），一条白线后是底栏；关闭键骑在右上角外缘。暗色，在浅色和深色桌面上都读得清。
 */
export interface CommFloatProps extends Pick<HTMLAttributes<HTMLElement>, 'onMouseEnter' | 'onMouseLeave' | 'onChange' | 'role'> {
  /** 标题带上的名字 */
  name: string;
  /** 正在说话：点阵块里的对讲机图标闪动 */
  speaking?: boolean;
  /** 骑在右上角外缘的关闭键 */
  close?: ReactNode;
  /** 消息区 */
  children: ReactNode;
  /** 白线下的底栏；不给时没有白线 */
  foot?: ReactNode;
  /** 宽一档：长回复 */
  wide?: boolean;
  /** 给入场动画认的名字：标题带、消息区 */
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
