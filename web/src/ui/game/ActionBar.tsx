import type { CSSProperties, ReactNode } from 'react';
import { Barcode, MicroLabel } from './Marks';
import styles from './ActionBar.module.css';

/** 底部动作条外框：深色毛玻璃条，顶边白细线，左段顶边一条黄色进度线（白菱形头）或循环时流动的斜纹，左槽、斜双线分隔、右槽，两端细线和微型标注、右端条码。高 60，页面可用 `--ab-h` 改。 */
export interface ActionBarProps {
  /** 读屏名称 */
  label: string;
  /** 左槽（主键、分段开关） */
  left: ReactNode;
  /** 右槽（改动说明、白胶囊、保存键） */
  right?: ReactNode;
  /** 0–1：左段顶边黄线的长度（播放进度）；不给不画 */
  progress?: number;
  /** 循环播放中：左段顶边是一条流动的黄斜纹（代替进度） */
  looping?: boolean;
  /** 左端的微型英文 */
  micro?: string;
}

export function ActionBar({ label, left, right, progress, looping, micro }: ActionBarProps) {
  const p = progress == null ? null : Math.min(1, Math.max(0, progress));
  return (
    <div role="group" aria-label={label} className={styles.bar} data-stub="ActionBar">
      <span className={styles.edge} aria-hidden="true">
        <i className={styles.tick} />
        {micro && <MicroLabel>{micro}</MicroLabel>}
      </span>
      <div className={styles.slot} data-side="left">
        {looping ? (
          <i className={styles.prog} data-looping="" aria-hidden="true" />
        ) : (
          p != null && <i className={styles.prog} style={{ '--p': p } as CSSProperties} aria-hidden="true" />
        )}
        {left}
      </div>
      {right != null && (
        <>
          <i className={styles.split} aria-hidden="true" />
          <div className={styles.slot} data-side="right">
            {right}
          </div>
        </>
      )}
      <span className={styles.end} aria-hidden="true">
        <Barcode width={30} height={18} />
      </span>
    </div>
  );
}
