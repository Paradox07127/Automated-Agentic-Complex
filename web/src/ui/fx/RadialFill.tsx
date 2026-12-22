import type { CSSProperties } from 'react';
import { toneVar, type FxTone } from './tone';
import styles from './RadialFill.module.css';

/** 径向填充（游戏 Image filled radial360）：conic-gradient 遮罩按 --fill 露出一段弧。 */
export interface RadialFillProps {
  /** 填充比例 0–1 */
  amount: number;
  /** 直径 px */
  size: number;
  /** 起点，游戏 Origin360：right 1、top 2；默认 top */
  origin?: 'top' | 'right';
  /** 环宽 px；不给时填满整个圆 */
  thickness?: number;
  /** 颜色，默认 ring-yellow */
  tone?: FxTone;
}

const FROM = { top: '0deg', right: '90deg' } as const;

export function RadialFill({ amount, size, origin = 'top', thickness, tone = 'ring-yellow' }: RadialFillProps) {
  const style = {
    '--fill': amount,
    '--fill-from': FROM[origin],
    '--fill-c': toneVar(tone),
    '--fill-thick': thickness ? `${thickness}px` : '100%',
    width: size,
    height: size,
  } as CSSProperties;
  return <span className={styles.fill} style={style} data-stub="RadialFill" aria-hidden="true" />;
}
