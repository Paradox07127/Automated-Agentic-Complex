import { useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { Icon, type IconName } from '../Icon';
import { useToggleClip } from '../ToggleClip';
import { useControlled } from '../useControlled';
import { MicroLabel } from './Marks';
import styles from './GameSeg.module.css';

/** 游戏分段开关：深色斜切槽，选中的白块滑过去（底边一小段黄），默认值那段下面一个小点；setting 是设置页的圆角灰槽白旋钮。role=radiogroup，←→ Home End 切换。 */
export interface GameSegProps {
  /** 选项，等宽；`title` 是悬停提示（禁用原因），`icon` 画在字前 */
  options: Array<{ value: string; label: string; disabled?: boolean; title?: string; icon?: IconName }>;
  /** 当前值 */
  value: string;
  /** 默认值：那段下面一个小点 */
  defaultValue?: string;
  /** compact：矮一号、窄一号（925 档）；setting 变体下是 200 宽的短槽；row：行内档，setting 的样子、高 25、宽按选项（至少 120），不看 variant */
  size?: 'normal' | 'compact' | 'row';
  /** 读屏名称 */
  label: string;
  /** plain：速度、播放方式；setting：设置行（ToggleSetting），34 高圆角灰槽白旋钮（与 Switch 同一套画法），宽到 --cw（默认 330） */
  variant?: 'plain' | 'setting';
  /** 槽上方的说明（中文）和它的微型英文 */
  caption?: string;
  micro?: string;
  /** 整组禁用（锁定） */
  disabled?: boolean;
  onChange?: (value: string) => void;
  /** data-* 属性写到根元素上（顶栏的 Q/E 认 data-page-tabs） */
  [data: `data-${string}`]: string | boolean | undefined;
}

const NEXT: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export function GameSeg({ options, value, defaultValue, size = 'normal', label, variant = 'plain', caption, micro, disabled, onChange, ...data }: GameSegProps) {
  const [current, setCurrent] = useControlled(value, onChange);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const track = useRef<HTMLDivElement>(null);
  const enabled = disabled ? [] : options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const sel = options.findIndex((o) => o.value === current);
  const tabStop = sel >= 0 && enabled.includes(sel) ? sel : (enabled[0] ?? sel);
  // Two options play toggleToLeft / toggleToRight (the knob's nudge and the labels' fade) on each flip.
  useToggleClip(track, options.length === 2 ? sel <= 0 : true);

  const pick = (i: number) => {
    const o = options[i];
    if (!o || !enabled.includes(i)) return;
    if (o.value !== current) setCurrent(o.value);
    refs.current[i]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (enabled.length === 0) return;
    const pos = Math.max(0, enabled.indexOf(sel));
    const step = NEXT[e.key];
    const target = step ? enabled[(pos + step + enabled.length) % enabled.length] : e.key === 'Home' ? enabled[0] : e.key === 'End' ? enabled[enabled.length - 1] : undefined;
    if (target === undefined) return;
    e.preventDefault();
    pick(target);
  };

  const place = { '--n': options.length, '--i': Math.max(0, sel) } as CSSProperties;
  const look = size === 'row' ? 'setting' : variant;
  // The shell's Q / E steps page tabs by data-tab and data-on.
  const pageTabs = 'data-page-tabs' in data;
  const skin = (base?: string, part?: string) => (look === 'setting' ? `${base} ${part}` : base);
  return (
    <div {...data} className={styles.seg} data-stub="GameSeg" data-variant={look} data-size={size} aria-disabled={disabled || undefined}>
      {caption && (
        <span className={styles.cap} aria-hidden="true">
          {caption}
          {micro && <MicroLabel>{micro}</MicroLabel>}
        </span>
      )}
      <div ref={track} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} className={skin(styles.track, styles.skinTrack)} style={place} onKeyDown={onKeyDown}>
        {sel >= 0 && <i className={skin(styles.knob, styles.skinKnob)} data-g="knob" aria-hidden="true" />}
        {options.map((o, i) => (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            className={styles.opt}
            aria-checked={i === sel}
            disabled={disabled || o.disabled}
            tabIndex={i === tabStop ? 0 : -1}
            title={o.title}
            data-default={(defaultValue != null && o.value === defaultValue) || undefined}
            data-tab={pageTabs ? '' : undefined}
            data-on={(pageTabs && i === sel) || undefined}
            data-g={options.length === 2 ? (i === 0 ? 'leftText' : 'rightText') : undefined}
            onClick={() => pick(options.length === 2 && i === sel ? 1 - i : i)}
          >
            {o.icon && <Icon name={o.icon} size={12} />}
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
