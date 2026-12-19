import type { Ref } from 'react';
import { Icon } from '../Icon';
import styles from './CornerKey.module.css';

/** 角色页左下两键（游戏 charinfopanel 的 ExpandListButton 和 PreviewBtn）：`list` 是白色直角三角键带九宫格，`preview` 是白圆角小方块带放大镜。常态白 25% 半透明、图标黑 45%；白色高亮层只在悬停时出现，按下时换成深灰层。 */
export interface CornerKeyProps {
  kind: 'list' | 'preview';
  /** 读屏名称和悬停提示 */
  label: string;
  onClick: () => void;
  /** `list` 弹出的层开着：aria-expanded，并带 aria-haspopup=dialog */
  expanded?: boolean;
  ref?: Ref<HTMLButtonElement>;
  'data-guide'?: string;
}

export function CornerKey({ kind, label, onClick, expanded, ref, ...rest }: CornerKeyProps) {
  return (
    <button
      ref={ref}
      type="button"
      className={styles.key}
      data-kind={kind}
      data-stub="CornerKey"
      aria-label={label}
      title={label}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-expanded={expanded}
      onClick={onClick}
      {...rest}
    >
      <span className={styles.face} aria-hidden="true" />
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.ic} aria-hidden="true">
        <Icon name={kind === 'list' ? 'grid' : 'search'} size={kind === 'list' ? 14 : 20} />
      </span>
    </button>
  );
}
