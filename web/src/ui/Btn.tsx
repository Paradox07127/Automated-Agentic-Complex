import { useEffect, useImperativeHandle, useRef, useState, type AriaAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import i18next from '../i18n';
import { useCompact } from './compact';
import { Icon, type IconName } from './Icon';
import { Kbd } from './Kbd';
import { useReasonTip } from './ReasonTip';
import styles from './Btn.module.css';
import denseStyles from './BtnDense.module.css';
import hintStyles from './BtnHint.module.css';
import pressStyles from './BtnPressed.module.css';

/**
 * 按钮（游戏胶囊键）：primary 黄=确认，secondary 深=取消，ghost 白=前往或次要，danger 红=不可恢复；dark 半透明深灰入口，
 * text 无胶囊。lg / deck / md 带左短线、右侧等高线和右端圆形图标尾；sm / xs 是小胶囊。primary 每个视图只放 1 个；危险批准只能用鼠标点。
 */
export interface BtnProps {
  /**
   * 变体，默认 ghost（浅色胶囊，无图标位）。
   * link：行内文字链，正文色、黄下划线，没有胶囊；只有 sm 一种高（24）。
   * dark：打开别处的次要入口（游戏档案页的深灰胶囊）：半透明深灰、细浅边、白字，icon 是探出胶囊左端的大图标，配 go。
   */
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'text' | 'link' | 'dark';
  /** lg 高 38（主操作，最小宽 150）/ deck 34（面板里的操作台）/ md 32（页脚，默认；SRowCompactScope 里默认 xs）/ sm 27 / xs 24（窄行里）/ mini 22（只给 text：深色行行尾的小字键，如演出列表的「移出」；dense 时是 22 见方的 ◀ ▶） */
  size?: 'lg' | 'deck' | 'md' | 'sm' | 'xs' | 'mini';
  /** 最小宽 px：样机给一排操作定宽时用（如任务页的 200） */
  minWidth?: number;
  /** 只对 sm、mini：sm 去掉左右内边距（窄条里并排平分宽度的键）；mini 成 22 见方、11 px 的符号键（◀ ▶） */
  dense?: boolean;
  /** 文字前的图标 */
  icon?: IconName;
  /** 右端圆形图标尾：check 确认、close 取消、chev 前往（游戏的三种后缀贴图）；不给时 lg / deck / md 的 primary 用勾、secondary 用箭头；sm / xs 只有给了才带；false 不带（功能详情的「关闭」） */
  tail?: IconName | false;
  /** 打开别的页面或系统：lg / deck / md 是前往图标尾，sm / xs 是文字后空一格写 »（和文字是一段字） */
  go?: boolean;
  /** 读屏名称；文字只是符号时给 */
  label?: string;
  /** 键帽文字，例如 esc、⏎ */
  kbd?: string;
  /** 加载中：底上斜纹滑动（text、link 没有胶囊，斜纹铺在字下），点击无效 */
  loading?: boolean;
  /** 切换类按钮的按下态：写 aria-pressed，向右下沉 1 px、没有阴影 */
  pressed?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因（禁用时必给）：悬停和聚焦时用 ⓘ 同款浮层说明，同 IconBtn */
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
  const reason = useReasonTip(btn, (disabled && disabledReason) || undefined);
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

  const lead = !icon ? null : v === 'dark' ? (
    <span className={styles.hang} aria-hidden="true">
      <Icon name={icon} size={24} />
    </span>
  ) : (
    <span className={styles.ic} aria-hidden="true">
      <Icon name={icon} size={long ? 16 : 15} />
    </span>
  );

  const button = (
    <button
      ref={btn}
      type="button"
      className={`${styles.btn} ${styles[v]} ${styles[size]} ${pressStyles.press}${dense ? ` ${denseStyles.dense}` : ''}`}
      style={minWidth ? { minWidth } : undefined}
      data-stub="Btn"
      data-variant={v}
      data-size={size}
      data-dense={(dense && (size === 'sm' || size === 'mini')) || undefined}
      data-icon={icon}
      data-tail={slot}
      data-loading={loading || undefined}
      data-mouse-only={mouseOnly || undefined}
      // The » is read as part of the words; the name stays the words alone.
      aria-label={label ?? (goMark && typeof children === 'string' ? children : undefined)}
      tabIndex={tabIndex}
      {...aria}
      aria-pressed={pressed}
      aria-disabled={disabled || undefined}
      aria-busy={loading || undefined}
      {...reason.props}
      title={disabled ? undefined : mouseOnly ? mouseOnlyHint() : tip}
      onClick={() => {
        if (!inactive) onClick?.();
      }}
      onKeyDown={(e) => {
        blockKeys(e);
        reason.props.onKeyDown?.(e);
      }}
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
    <span className={hintStyles.wrap}>
      {button}
      {reason.tip}
      {hint && (
        <span role="status" className={hintStyles.hint}>
          {mouseOnlyHint()}
        </span>
      )}
    </span>
  );
}
