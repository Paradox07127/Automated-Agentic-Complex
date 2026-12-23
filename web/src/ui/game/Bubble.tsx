import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { Icon } from '../Icon';
import styles from './Bubble.module.css';

/** 对话气泡和它旁边的头像位 */
export interface BubbleProps extends Pick<HTMLAttributes<HTMLDivElement>, 'tabIndex' | 'onContextMenu' | 'onKeyDown'> {
  kind?: 'her' | 'me' | 'think';
  children?: ReactNode;
  /** 头像图地址；没有或读不出来时用 name 的第一个字，再没有画人形；false 不留头像位 */
  head?: string | false | undefined;
  name?: string | undefined;
  first?: boolean;
  /** line：对话页（.c-body .g-msg），42 px 方头像，用户的是好友图标 */
  look?: 'line';
}

function Face({ src, name }: { src: string | undefined; name: string | undefined }) {
  const [failed, setFailed] = useState<string | null>(null);
  const initial = name ? [...name][0] : undefined;
  return (
    <span className={styles.face} data-head="">
      {src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : initial ? initial : <Icon name="user" size={20} />}
    </span>
  );
}

export function Bubble({ kind = 'her', children, head, name, first = true, look, ...bubble }: BubbleProps) {
  return (
    <div className={styles.msg} data-stub="Bubble" data-kind={kind} data-look={look}>
      {head !== false && (
        <span className={styles.slot} data-head-slot="" aria-hidden="true">
          {first && <Face src={head} name={name} />}
        </span>
      )}
      <div className={styles.bub} data-bub="" {...bubble}>
        {children}
      </div>
    </div>
  );
}
