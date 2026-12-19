import type { HTMLAttributes } from 'react';
import styles from './WatchDeco.module.css';

/** 主页表盘上的装饰件，各对应游戏主菜单的一张贴图。 */
export type WatchPart =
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

/** 表盘装饰件：页面照常画它（类名、位置、透明度都由页面给）；有游戏贴图时换成对应贴图，颜色取页面给的 `--c`，没有时取表盘的线色。 */
export interface WatchDecoProps extends HTMLAttributes<HTMLSpanElement> {
  /** 哪一件 */
  part: WatchPart;
  /** 手表进场动画驱动的 data-g */
  g?: string;
}

export function WatchDeco({ part, g, className, ...rest }: WatchDecoProps) {
  return <span {...rest} className={className ? `${styles.deco} ${className}` : styles.deco} data-part={part} data-g={g} data-stub="WatchDeco" />;
}
