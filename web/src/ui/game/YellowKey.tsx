import type { Ref } from 'react';
import { Icon, type IconName } from '../Icon';
import { Kbd } from '../Kbd';
import { MicroLabel } from './Marks';
import styles from './YellowKey.module.css';

/** 黄色主键：游戏黄色确认胶囊（黄外圈、深色细线、带等高线纹的黄面、右下投影），图标在深色圆里；一屏只放一个。竖向款（动作条的方键）是同样做法的圆角矩形，图标和微型英文在上、字在下。忙时斜纹滚动、不接点击。 */
export interface YellowKeyProps {
  /** 字 */
  label: string;
  /** 深色块里的图标，默认 play */
  icon?: IconName;
  /** 字上方的微型英文；竖向款在图标右边 */
  micro?: string;
  /** 竖向款：默认 96 × 76，页面可用 `--yk-w` / `--yk-h` 改 */
  vertical?: boolean;
  /** 进行中（保存中）：斜纹滚过键面，点了不触发 */
  busy?: boolean;
  /** 禁用：灰底斜纹 */
  disabled?: boolean;
  /** 禁用原因（悬停提示） */
  disabledReason?: string;
  /** 键位提示（如 ⌘↵），用键帽画在字后面，不进读屏名 */
  shortcut?: string;
  /** 打开时就落焦点（菜单栏弹窗的「打开主窗口」） */
  autoFocus?: boolean;
  ref?: Ref<HTMLButtonElement>;
  onClick?: () => void;
}

export function YellowKey({ label, icon = 'play', micro, vertical, busy, disabled, disabledReason, shortcut, autoFocus, ref, onClick }: YellowKeyProps) {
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
  if (vertical)
    return (
      <button {...own} data-vertical="">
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
  return (
    <button {...own}>
      <span className={styles.face}>
        <span className={styles.ki}>
          <Icon name={icon} size={16} />
        </span>
        <span className={styles.txt}>
          {micro && <MicroLabel>{micro}</MicroLabel>}
          <span>{label}</span>
        </span>
        {cap}
      </span>
    </button>
  );
}
