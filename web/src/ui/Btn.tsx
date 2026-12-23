import { useEffect, useImperativeHandle, useRef, useState, type AriaAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import i18next from '../i18n';
import { useCompact } from './compact';
import { Icon, type IconName } from './Icon';
import { Kbd } from './Kbd';
import { useTip } from './InfoTip';
import styles from './Btn.module.css';

export interface BtnProps {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'text' | 'link';
  size?: 'lg' | 'deck' | 'md' | 'sm' | 'xs' | 'mini';
  /** 最小宽 px：样机给一排操作定宽时用（如任务页的 200） */
  minWidth?: number;
  /** 只对 sm、mini：sm 去掉左右内边距（窄条里并排平分宽度的键）；mini 成 22 见方、11 px 的符号键（◀ ▶） */
  dense?: boolean;
  icon?: IconName;
  /** 右端圆形图标尾：check 确认、close 取消、chev 前往（游戏的三种后缀贴图）；不给时 lg / deck / md 的 primary 用勾、secondary 用箭头；sm / xs 只有给了才带；false 不带（功能详情的「关闭」） */
  tail?: IconName | false;
  go?: boolean;
  label?: string;
  kbd?: string;
  loading?: boolean;
  /** 切换类按钮的按下态：写 aria-pressed，向右下沉 1 px、没有阴影 */
  pressed?: boolean;
  disabled?: boolean;
  /** 禁用原因（禁用时必给）：悬停和聚焦时用 ⓘ 同款浮层说明，同 IconBtn */
  disabledReason?: string;
  tip?: string;
  /** 只能用鼠标点（危险批准）：不响应 ⏎ 和空格 */
  mouseOnly?: boolean;
  tabIndex?: number;
  onClick?: () => void;
  children: ReactNode;
  'aria-haspopup'?: AriaAttributes['aria-haspopup'];
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  ref?: Ref<HTMLButtonElement>;
}

type Variant = NonNullable<BtnProps['variant']>;
type Size = NonNullable<BtnProps['size']>;

// danger has the round slot but no default glyph: only a real delete passes tail="del".
const TAIL: Partial<Record<Variant, IconName | null>> = { primary: 'check', secondary: 'chev', danger: null, ghost: null };
/** Sizes that carry the long capsule's short line, contour lines and the absolute tail. */
const LONG: ReadonlySet<Size> = new Set(['lg', 'deck', 'md']);
const mouseOnlyHint = (): string => i18next.t('ui:btn.mouseOnly');

export function Btn({ variant: v = 'ghost', size: asked, minWidth, dense, icon, tail, go, label, kbd, loading, pressed, disabled, disabledReason, tip, mouseOnly, tabIndex, onClick, children, ref, ...aria }: BtnProps) {
  const [hint, setHint] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => btn.current as HTMLButtonElement);
  const reason = useTip(btn, (disabled && disabledReason) || undefined);
  const compact = useCompact();
  const size = v === 'link' ? 'xs' : (asked ?? (compact ? 'xs' : 'md'));
  const long = LONG.has(size);
  const inactive = !!disabled || !!loading;
  const slot = TAIL[v] === undefined || tail === false ? undefined : (tail ?? (long ? (go ? 'chev' : (TAIL[v] ?? undefined)) : undefined));
  const goMark = go && slot !== 'chev';

  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(false), 2400);
    return () => clearTimeout(t);
  }, [hint]);

  const blockKeys = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!mouseOnly || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    if (e.type === 'keydown') setHint(true);
  };

  const lead = !icon ? null : (
    <span className={styles.ic} aria-hidden="true">
      <Icon name={icon} size={long ? 16 : 15} />
    </span>
  );

  const button = (
    <button
      ref={btn}
      type="button"
      className={`${styles.btn} ${styles[v]} ${styles[size]} ${styles.press}${dense ? ` ${styles.dense}` : ''}`}
      style={minWidth ? { minWidth } : undefined}
      data-stub="Btn"
      data-variant={v}
      data-size={size}
      data-dense={(dense && (size === 'sm' || size === 'mini')) || undefined}
      data-icon={icon}
      data-tail={slot}
      // The » is read as part of the words; the name stays the words alone.
      aria-label={label ?? (goMark && typeof children === 'string' ? children : undefined)}
      tabIndex={tabIndex}
      {...aria}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      aria-busy={loading || undefined}
      {...reason.hover}
      {...reason.focus}
      title={disabled ? undefined : mouseOnly ? mouseOnlyHint() : tip}
      onClick={() => {
        if (!inactive) onClick?.();
      }}
      onKeyDown={blockKeys}
      onKeyUp={blockKeys}
    >
      <span className={styles.face} aria-hidden="true">
        <span className={styles.contour} />
      </span>
      {long && <span className={styles.line} aria-hidden="true" />}
      {lead}
      <span className={styles.label}>{goMark ? (typeof children === 'string' ? `${children} »` : <>{children} »</>) : children}</span>
      {kbd && (
        <span className={styles.kbd} aria-hidden="true">
          <Kbd>{kbd}</Kbd>
        </span>
      )}
      {slot && (
        <span className={styles.sfx} aria-hidden="true">
          <Icon name={slot} size={long ? 16 : 12} />
        </span>
      )}
    </button>
  );

  // The reason lives outside the button so it describes, not names, it.
  if (!mouseOnly)
    return reason.tip ? (
      <>
        {button}
        {reason.tip}
      </>
    ) : (
      button
    );
  return (
    <span className={styles.wrap}>
      {button}
      {reason.tip}
      {hint && (
        <span role="status" className={styles.hint}>
          {mouseOnlyHint()}
        </span>
      )}
    </span>
  );
}
