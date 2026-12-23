import type { CSSProperties } from 'react';
import styles from './Marks.module.css';

/** 微型拉丁标注 */
export interface MicroLabelProps {
  children: string;
}

export function MicroLabel({ children }: MicroLabelProps) {
  return (
    <span className={styles.micro} data-stub="MicroLabel" aria-hidden="true">
      {children}
    </span>
  );
}

/** 黄色 NEW 角标：贴在上一层的右上角，位置和大小由那一层的 CSS 给 */
export function NewTag({ spoken }: { spoken?: boolean }) {
  return (
    <i className={styles.newTag} data-new="" aria-hidden={!spoken || undefined}>
      NEW
    </i>
  );
}

/** 菱形标 */
export interface DiamondProps {
  tone?: 'orange' | 'yellow';
  /** 边长 px，默认 9 */
  size?: number;
}

export function Diamond({ tone = 'orange', size = 9 }: DiamondProps) {
  return <i className={styles.diamond} data-stub="Diamond" data-tone={tone} style={{ '--d': `${size}px` } as CSSProperties} aria-hidden="true" />;
}

/** Bar widths in px, bar then gap, repeating; a fixed pattern so every barcode reads the same. */
const BARS = [1, 2, 2, 1, 1, 1, 3, 2, 1, 1, 2, 1, 1, 3, 1, 1, 3, 1, 1, 2, 1, 1, 2, 1, 3, 2];

/** 竖条码装饰 */
export interface BarcodeProps {
  /** 宽 px，默认 34 */
  width?: number;
  /** 条高 px，默认 10 */
  height?: number;
}

export function Barcode({ width = 34, height = 10 }: BarcodeProps) {
  const rects: Array<[number, number]> = [];
  for (let x = 0, i = 0; x < width; i += 2) {
    const w = BARS[i % BARS.length] ?? 1;
    rects.push([x, Math.min(w, width - x)]);
    x += w + (BARS[(i + 1) % BARS.length] ?? 1);
  }
  return (
    <span className={styles.barcode} data-stub="Barcode" aria-hidden="true">
      <svg className={styles.bars} width={width} height={height} viewBox={`0 0 ${width} ${height}`} focusable="false">
        {rects.map(([x, w]) => (
          <rect key={x} x={x} y={0} width={w} height={height} />
        ))}
      </svg>
    </span>
  );
}
