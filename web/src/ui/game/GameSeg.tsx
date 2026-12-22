import { useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { useCompact } from '../compact';
import { Icon, type IconName } from '../Icon';
import { useToggleClip } from '../ToggleClip';
import { useControlled } from '../useControlled';
import { MicroLabel } from './Marks';
import styles from './GameSeg.module.css';

/** 分段开关（游戏的白分段）：半透明灰圆角槽，选中的一段是白块，200 ms 滑过去；默认值那段字下一个小点。role=radiogroup，←→ Home End 切换。 */
export interface GameSegProps {
  /** 选项，等宽；`title` 是悬停提示（禁用原因），`icon` 画在字前 */
  options: Array<{ value: string; label: string; disabled?: boolean; title?: string; icon?: IconName }>;
  /** 当前值 */
  value: string;
  /** 默认值：那段下面一个小点 */
  defaultValue?: string;
  /** md 高 25（默认；SRowCompactScope 里默认 xs）；sm 高 24、12.5 px 字（面板里的控件行）；xs 高 22、12 px 字（表头和窄行） */
  size?: 'md' | 'sm' | 'xs';
  /** 宽 px；默认两段 120、三段以上 220（SRowCompactScope 里默认 auto）；auto 按字宽 */
  width?: number | 'auto';
  /** paper：纸面和浅色板上的深色选中块；bar：页面顶栏上的槽（记忆页「自动记录」），28 % 黑 */
  tone?: 'paper' | 'bar';
  /** 读屏名称 */
  label: string;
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

export function GameSeg({ options, value, defaultValue, size: asked, width: askedWidth, tone, label, caption, micro, disabled, onChange, ...data }: GameSegProps) {
  const compact = useCompact();
  const size = asked ?? (compact ? 'xs' : 'md');
  const width = askedWidth ?? (compact ? 'auto' : undefined);
  const [current, setCurrent] = useControlled(value, onChange);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const track = useRef<HTMLDivElement>(null);
  const enabled = disabled ? [] : options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const sel = options.findIndex((o) => o.value === current);
  // How many columns the white block slides in from: the last pick's column minus this one.
  const last = useRef(sel);
  const from = useRef(0);
  if (last.current !== sel) {
    from.current = last.current >= 0 && sel >= 0 ? last.current - sel : 0;
    last.current = sel;
  }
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

  const wide = width ?? (options.length > 2 ? 220 : 120);
  const place = { '--gs-from': from.current, width: wide } as CSSProperties;
  // The shell's Q / E steps page tabs by data-tab and data-on.
  const pageTabs = 'data-page-tabs' in data;
  return (
    <div {...data} className={styles.seg} data-stub="GameSeg" data-size={size} data-tone={tone} aria-disabled={disabled || undefined}>
      {caption && (
        <span className={styles.cap} aria-hidden="true">
          {caption}
          {micro && <MicroLabel>{micro}</MicroLabel>}
        </span>
      )}
      <div ref={track} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} className={styles.track} style={place} onKeyDown={onKeyDown}>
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
            <span className={styles.hit} aria-hidden="true" />
            {o.icon && <Icon name={o.icon} size={12} />}
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
