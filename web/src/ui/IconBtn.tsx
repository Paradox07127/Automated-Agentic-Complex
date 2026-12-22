import { useImperativeHandle, useRef, type AriaAttributes, type Ref } from 'react';
import { Icon, type IconName } from './Icon';
import { useReasonTip } from './ReasonTip';
import styles from './IconBtn.module.css';

/** 图标按钮（深色药丸；close 为圆形点按区）：必须有 aria-label 和 tooltip。 */
export interface IconBtnProps {
  /** 图标 */
  icon: IconName;
  /** aria-label 与 tooltip */
  label: string;
  /** 50×32 / 36×24（close 为 32 / 24 圆），默认 md；sm 放在 24 高的行里 */
  size?: 'md' | 'sm';
  /** round：24 px 圆形徽标，不看 size；disc：27 px 圆形图标键（深底白图标、细浅边），不看 size；square：22 px 深色方键（简报日期的 ‹ ›），不看 size */
  shape?: 'pill' | 'round' | 'disc' | 'square';
  /** 切换类按钮的按下态 */
  pressed?: boolean;
  /** 打开菜单或面板的按钮：展开时写 aria-expanded，样子同 Btn 的按下态 */
  expanded?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因：给了就保持可聚焦，悬停和聚焦时用 ⓘ 同款浮层说明 */
  disabledReason?: string;
  /** 点击 */
  onClick?: () => void;
  /** 打开菜单的按钮（Menu 的触发键）：写到 button 上；展开与否用 expanded */
  'aria-haspopup'?: AriaAttributes['aria-haspopup'];
  'aria-controls'?: string;
  /** 指向 button（不是浮层） */
  ref?: Ref<HTMLButtonElement>;
}

export function IconBtn({ icon, label, size = 'md', shape, pressed, expanded, disabled, disabledReason, onClick, ref, ...aria }: IconBtnProps) {
  const btn = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => btn.current as HTMLButtonElement);
  const why = disabled && disabledReason ? disabledReason : undefined;
  const reason = useReasonTip(btn, why);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={styles.btn}
        data-stub="IconBtn"
        data-icon={icon}
        data-size={size}
        data-shape={shape}
        aria-label={label}
        {...aria}
        title={why ? undefined : label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        aria-disabled={why ? true : undefined}
        {...reason.props}
        disabled={disabled && !why}
        onClick={why ? undefined : onClick}
      >
        <Icon name={icon} size={size === 'sm' && shape !== 'disc' ? 12 : shape === 'round' || shape === 'disc' ? 14 : 16} />
      </button>
      {reason.tip}
    </>
  );
}
