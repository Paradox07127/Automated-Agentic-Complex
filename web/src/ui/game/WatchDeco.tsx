import type { HTMLAttributes } from 'react';
import styles from './WatchDeco.module.css';

/** 主页表盘上的装饰件，各对应游戏主菜单的一张贴图 */
type WatchPart =
  | 'outRing'
  | 'ringDot'
  | 'sideFrame'
  | 'dotGrid'
  | 'mainRing'
  | 'wordmark'
  | 'wordmarkBloom'
  | 'blueRing'
  | 'triangle'
  | 'tick'
  | 'cross'
  | 'logo'
  | 'arrowLineUp'
  | 'arrowLineDown'
  | 'barGlow';

/** 表盘装饰件 */
export interface WatchDecoProps extends HTMLAttributes<HTMLSpanElement> {
  part: WatchPart;
  g?: string;
}

export function WatchDeco({ part, g, className, ...rest }: WatchDecoProps) {
  return <span {...rest} className={className ? `${styles.deco} ${className}` : styles.deco} data-part={part} data-g={g} data-stub="WatchDeco" />;
}
