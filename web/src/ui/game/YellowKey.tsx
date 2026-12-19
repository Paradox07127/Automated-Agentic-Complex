import type { Ref } from 'react';
import { Icon, type IconName } from '../Icon';
import { Kbd } from '../Kbd';
import { MicroLabel } from './Marks';
import styles from './YellowKey.module.css';

/** 黄色方键（菜单栏控制台的「打开主窗口」）：黄外圈、深色细线、带等高线纹的黄面的圆角矩形，图标在深色圆里、微型英文在它右边，字在下；一屏只放一个。横向的黄色主操作用 Btn primary。忙时斜纹滚动、不接点击。 */
export interface YellowKeyProps {
  /** 字 */
  label: string;
  /** 深色块里的图标，默认 play */
  icon?: IconName;
  /** 图标右边的微型英文 */
  micro?: string;
  /** 进行中（保存中）：斜纹滚过键面，点了不触发 */
  busy?: boolean;
  /** 禁用：灰底斜纹 */
  disabled?: boolean;
  /** 禁用原因（悬停提示） */
  disabledReason?: string;
  /** 键位提示（如 ⌘↵），用键帽画在右下角，不进读屏名 */
  shortcut?: string;
  /** 打开时就落焦点（菜单栏弹窗的「打开主窗口」） */
  autoFocus?: boolean;
  ref?: Ref<HTMLButtonElement>;
  onClick?: () => void;
}

export function YellowKey({ label, icon = 'play', micro, busy, disabled, disabledReason, shortcut, autoFocus, ref, onClick }: YellowKeyProps) {
  const cap = shortcut && (
    <span className={styles.cap} aria-hidden="true">
      <Kbd>{shortcut}</Kbd>
    </span>
  );
  const own = {
    ref,
    type: 'button' as const,
    className: styles.key,
    'data-stub': 'YellowKey',
    'aria-busy': busy || undefined,
    disabled,
    autoFocus,
    title: disabled ? disabledReason : undefined,
    onClick: busy ? undefined : onClick,
  };
  return (
    <button {...own}>
      <span className={styles.tall}>
        <span className={styles.top}>
          <span className={styles.ki}>
            <Icon name={icon} size={16} />
          </span>
          {micro && <MicroLabel>{micro}</MicroLabel>}
        </span>
        <span className={styles.lbl}>{label}</span>
        {cap}
      </span>
    </button>
  );
}
