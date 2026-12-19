import { useEffect, useId, useState, type AriaAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import i18next from '../i18n';
import { Icon, type IconName } from './Icon';
import { Kbd } from './Kbd';
import styles from './Btn.module.css';
import denseStyles from './BtnDense.module.css';
import hintStyles from './BtnHint.module.css';
import pressStyles from './BtnPressed.module.css';

/**
 * 按钮（.ef-btn）：胶囊。primary 黄、ghost 浅、secondary 深灰、dark 半透明深灰入口、
 * danger 红、text 无胶囊。primary 每个视图只放 1 个；危险批准只能用鼠标点。
 */
export interface BtnProps {
  /**
   * 变体，默认 ghost（浅色胶囊，无图标位）。
   * link：行内文字链，正文色、黄下划线，没有胶囊；只有 sm 一种高（24）。
   * dark：打开别处的次要入口（游戏档案页的深灰胶囊）：半透明深灰、细浅边、白字，icon 是探出胶囊左端的大图标，配 go。
   */
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'text' | 'link' | 'dark';
  /** 高 36 / 32 / 24，默认 md */
  size?: 'lg' | 'md' | 'sm';
  /** 只对 sm：去掉左右内边距（窄条里并排平分宽度的键，如卡脚的 ◀ ▶ 移出） */
  dense?: boolean;
  /** 图标：带图标位的变体放进右端圆位（没给 tail 时），其余放在文字前 */
  icon?: IconName;
  /** 右端圆形图标位的图标；不给时 primary 用勾、secondary 用箭头；sm 只有给了 tail 才带图标位 */
  tail?: IconName;
  /** 打开别的页面或系统：文字后一个 » */
  go?: boolean;
  /** 读屏名称；文字只是符号时给 */
  label?: string;
  /** 键帽文字，例如 esc、⏎ */
  kbd?: string;
  /** 加载中：图标位（或前置位）换加载环 */
  loading?: boolean;
  /** 切换类按钮的按下态：写 aria-pressed，向右下沉 1 px、没有阴影 */
  pressed?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因，作为 tooltip（禁用时必给） */
  disabledReason?: string;
  /** 可用时的悬停提示：文字没说清点了去哪时给 */
  tip?: string;
  /** 只能用鼠标点（危险批准）：不响应 ⏎ 和空格 */
  mouseOnly?: boolean;
  /** -1：不进 Tab 顺序（旁边的输入框已能用键盘做同一件事） */
  tabIndex?: number;
  /** 点击 */
  onClick?: () => void;
  /** 按钮文字 */
  children: ReactNode;
  /** 打开菜单或弹层的按钮（Menu 的触发键）：写到 button 上 */
  'aria-haspopup'?: AriaAttributes['aria-haspopup'];
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  /** 指向 button */
  ref?: Ref<HTMLButtonElement>;
}

type Variant = NonNullable<BtnProps['variant']>;

// danger has the round slot but no default glyph: only a real delete passes tail="del".
const TAIL: Partial<Record<Variant, IconName | null>> = { primary: 'check', secondary: 'chev', danger: null };
const mouseOnlyHint = (): string => i18next.t('ui:btn.mouseOnly');

export function Btn({ variant: v = 'ghost', size: asked = 'md', dense, icon, tail, go, label, kbd, loading, pressed, disabled, disabledReason, tip, mouseOnly, tabIndex, onClick, children, ref, ...aria }: BtnProps) {
  const [hint, setHint] = useState(false);
  const reasonId = useId();
  const size = v === 'link' ? 'sm' : asked;
  const inactive = !!disabled || !!loading;
  const slot = TAIL[v] !== undefined && (size !== 'sm' || !!tail) ? (tail ?? icon ?? TAIL[v] ?? undefined) : undefined;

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

  // Without a tail the icon already sits in the round slot.
  const lead = !icon || (slot && !tail) ? null : v === 'dark' ? (
    <span className={styles.hang} aria-hidden="true">
      <Icon name={icon} size={24} />
    </span>
  ) : (
    <Icon name={icon} size={size === 'sm' ? 14 : 16} />
  );

  const button = (
    <button
      ref={ref}
      type="button"
      className={`${styles.btn} ${styles[v]}${size === 'md' ? '' : ` ${styles[size]}`} ${pressStyles.press}${dense ? ` ${denseStyles.dense}` : ''}`}
      data-stub="Btn"
      data-variant={v}
      data-size={size}
      data-dense={(dense && size === 'sm') || undefined}
      data-icon={icon}
      data-tail={slot}
      data-loading={loading || undefined}
      data-mouse-only={mouseOnly || undefined}
      aria-label={label}
      tabIndex={tabIndex}
      {...aria}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      aria-busy={loading || undefined}
      aria-describedby={disabled && disabledReason ? reasonId : undefined}
      title={disabled ? disabledReason : mouseOnly ? mouseOnlyHint() : tip}
      onClick={() => {
        if (!inactive) onClick?.();
      }}
      onKeyDown={blockKeys}
      onKeyUp={blockKeys}
    >
      <span className={styles.base} aria-hidden="true" />
      {lead}
      {size === 'lg' && <span className={styles.dash} aria-hidden="true" />}
      <span className={styles.label}>{children}</span>
      {go && (
        <span className={styles.go} aria-hidden="true">
          »
        </span>
      )}
      <span className={styles.contour} aria-hidden="true" />
      {kbd && (
        <span className={styles.kbd} aria-hidden="true">
          <Kbd>{kbd}</Kbd>
        </span>
      )}
      {slot && (
        <span className={styles.sfx} aria-hidden="true">
          <Icon name={slot} size={size === 'md' ? 12 : 14} />
        </span>
      )}
    </button>
  );

  // The reason lives outside the button so it describes, not names, it.
  const reason = disabled && disabledReason && (
    <span id={reasonId} hidden>
      {disabledReason}
    </span>
  );

  if (!mouseOnly)
    return reason ? (
      <>
        {button}
        {reason}
      </>
    ) : (
      button
    );
  return (
    <span className={hintStyles.wrap}>
      {button}
      {reason}
      {hint && (
        <span role="status" className={hintStyles.hint}>
          {mouseOnlyHint()}
        </span>
      )}
    </span>
  );
}
