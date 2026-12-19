import type { ReactNode } from 'react';
import styles from './PickBar.module.css';

/** 多选时列表上方的深色条（.cr-multi）：左边「已选 N 个」（数字黄、粗）和一句小字，右边一组键（全选、取消选择、删除所选）。 */
export interface PickBarProps {
  /** 读屏名称 */
  label: string;
  /** 「已选 N 个」；数字包在 <b> 里 */
  count: ReactNode;
  /** 数字后的小字 */
  note?: ReactNode;
  actions: ReactNode;
}

export function PickBar({ label, count, note, actions }: PickBarProps) {
  return (
    <div role="toolbar" aria-label={label} className={styles.bar} data-stub="PickBar" data-depth="" data-theme="dark">
      <span className={styles.count}>{count}</span>
      {note != null && <small className={styles.note}>{note}</small>}
      <span className={styles.sp} />
      {actions}
    </div>
  );
}

/** 多选行左格里的勾选框（.cr-ck）：14 px 白框；选上是游戏的勾（icon_common_select），配 DarkRow 的选中态；locked 是勾不上的行，框转淡。 */
export interface PickBoxProps {
  picked: boolean;
  locked?: boolean;
}

export function PickBox({ picked, locked }: PickBoxProps) {
  return <i className={styles.box} data-stub="PickBox" data-picked={picked || undefined} data-locked={locked || undefined} aria-hidden="true" />;
}
