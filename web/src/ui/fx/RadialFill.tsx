import type { CSSProperties } from 'react';
import styles from './RadialFill.module.css';

export interface RadialFillProps {
  amount: number;
  /** 直径 px */
  size: number;
  origin?: 'top' | 'right';
  /** 环宽 px；不给时填满整个圆 */
  thickness: number;
  tone: 'yellow' | 'ring-yellow';
}

const FROM = { top: '0deg', right: '90deg' } as const;

export function RadialFill({ amount, size, origin = 'top', thickness, tone }: RadialFillProps) {
  const style = {
    '--fill': amount,
    '--fill-from': FROM[origin],
    '--fill-c': `var(--ef-g-${tone})`,
    '--fill-thick': `${thickness}px`,
    width: size,
    height: size,
  } as CSSProperties;
  return <span className={styles.fill} style={style} data-stub="RadialFill" aria-hidden="true" />;
}
