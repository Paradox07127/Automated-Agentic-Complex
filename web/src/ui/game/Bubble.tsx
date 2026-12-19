import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { Icon } from '../Icon';
import styles from './Bubble.module.css';

/** 对话气泡和它旁边的头像位：her 她的（左，深灰）、me 我的（右，浅色）、think 思考中（虚线框）。有游戏贴图时用游戏的九宫格气泡，没有时是圆角矩形。只画一条，不管消息列表。 */
export interface BubbleProps extends Pick<HTMLAttributes<HTMLDivElement>, 'tabIndex' | 'onContextMenu' | 'onKeyDown'> {
  /** 默认 her */
  kind?: 'her' | 'me' | 'think';
  /** 气泡里的内容 */
  children?: ReactNode;
  /** 头像图地址；没有或读不出来时用 name 的第一个字，再没有画人形；false 不留头像位 */
  head?: string | false | undefined;
  /** 说话人的名字，只用来给头像取首字 */
  name?: string | undefined;
  /** 同一人连续几条里的第一条：画头像；后面几条只留出头像的位置，默认 true */
  first?: boolean;
}

function Face({ src, name }: { src: string | undefined; name: string | undefined }) {
  const [failed, setFailed] = useState<string | null>(null);
  const initial = name ? [...name][0] : undefined;
  return (
    <span className={styles.face} data-head="" data-depth="">
      {src && failed !== src ? <img src={src} alt="" onError={() => setFailed(src)} /> : initial ? initial : <Icon name="user" size={20} />}
    </span>
  );
}

export function Bubble({ kind = 'her', children, head, name, first = true, ...bubble }: BubbleProps) {
  return (
    <div className={styles.msg} data-stub="Bubble" data-kind={kind} data-first={first || undefined}>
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
