import { useImperativeHandle, useRef, type AriaAttributes, type MouseEvent, type Ref } from 'react';
import { Icon, type IconName } from './Icon';
import { useTip } from './InfoTip';
import styles from './IconBtn.module.css';

export interface IconBtnProps {
  id?: string;
  icon: IconName;
  label: string;
  size?: 'md' | 'sm';
  /** round：24 px 圆形徽标，不看 size；disc：27 px 圆形图标键（深底白图标、细浅边），不看 size；square：22 px 深色方键（简报日期的 ‹ ›），不看 size；bare：28 px 无底圆键（列表行里的收藏、更多），不看 size */
  shape?: 'round' | 'disc' | 'square' | 'bare';
  /** 主操作（发送）：黄底 */
  primary?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  /** 禁用原因：给了就保持可聚焦，悬停和聚焦时用 ⓘ 同款浮层说明 */
  disabledReason?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  'aria-haspopup'?: AriaAttributes['aria-haspopup'];
  'aria-controls'?: string;
  ref?: Ref<HTMLButtonElement>;
}

export function IconBtn({ icon, label, size = 'md', shape, primary, pressed, expanded, disabled, disabledReason, onClick, ref, ...aria }: IconBtnProps) {
  const btn = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => btn.current as HTMLButtonElement, []);
  const why = disabled && disabledReason ? disabledReason : undefined;
  const reason = useTip(btn, why);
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
        data-primary={primary || undefined}
        aria-label={label}
        {...aria}
        title={why ? undefined : label}
        aria-pressed={pressed}
        aria-expanded={expanded}
        aria-disabled={why ? true : undefined}
        {...reason.hover}
        {...reason.focus}
        disabled={disabled && !why}
        onClick={why ? undefined : onClick}
      >
        <Icon name={icon} size={size === 'sm' && shape !== 'disc' ? 12 : shape === 'round' || shape === 'disc' ? 14 : 16} />
      </button>
      {reason.tip}
    </>
  );
}
