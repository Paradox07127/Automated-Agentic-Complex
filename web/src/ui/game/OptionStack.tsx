import { useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { fxCalm } from '../fx/motion';
import { Icon, type IconName } from '../Icon';
import styles from './OptionStack.module.css';

/** A row's leave and the stagger between rows, as OptionStack.module.css plays them. */
const OUT_MS = 90;
const STAGGER_MS = 40;

/** 选项列的一行。 */
export interface OptionStackItem {
  id: string;
  label: string;
  icon: IconName;
  /** 做不了的原因：整行变暗，原因进悬停提示，点了不触发 */
  off?: string;
  /** 正在进行（在录音）：图标落在红色圆底上、闪 */
  live?: boolean;
}

/** 交互选项列（游戏 F 交互选项）：竖排的行，每行一块深色底板，朝她的一端是半圆、图标在半圆里，另一端渐隐；悬停加白描边，按下变暗、整行下沉。side=left 时镜像。紧凑款是只留图标的圆键，名字进悬停提示。 */
export interface OptionStackProps {
  items: readonly OptionStackItem[];
  /** 列在她哪一侧：right（默认）半圆在左、往右渐隐，left 镜像 */
  side?: 'left' | 'right';
  /** 紧凑款：只留图标的圆键 */
  compact?: boolean;
  /** 键盘落在哪一行（同悬停的样子） */
  hot?: string;
  /** 列尾的一行状态（「免打扰到 15:30」） */
  note?: ReactNode;
  /** 读屏名称 */
  label?: string;
  onPick: (id: string) => void;
  /** 点做不了的行（例如跳到设置里打开它）；不给时这种行点了没反应 */
  onPickOff?: (id: string) => void;
  /** 指针按下一行（按住说话）；做不了的行不报 */
  onPressStart?: (id: string) => void;
  /** 按下的那行在行上松开（up），或被打断、在行外松开（cancel：之后没有 click） */
  onPressEnd?: (id: string, end: 'up' | 'cancel') => void;
  /** 收起中：各行自下而上退场，播完调一次 onLeft，父组件据此卸载；减少动效和 `.still` 下立即调 */
  leaving?: boolean;
  onLeft?: () => void;
}

export function OptionStack({ items, side = 'right', compact, hot, note, label, onPick, onPickOff, onPressStart, onPressEnd, leaving, onLeft }: OptionStackProps) {
  const pressed = useRef<string | null>(null);
  /** The last press ended off its row: the click it still gets (the row holds the pointer) picks nothing. */
  const releasedOff = useRef(false);
  /** The pressed row's rect at the press: the column re-renders under a still pointer (说话 leaves only itself). */
  const pressedRect = useRef<DOMRect | null>(null);
  const leftRef = useRef(onLeft);
  leftRef.current = onLeft;
  useEffect(() => {
    if (!leaving) return;
    if (fxCalm()) {
      leftRef.current?.();
      return;
    }
    const t = setTimeout(() => leftRef.current?.(), OUT_MS + (items.length - 1) * STAGGER_MS);
    return () => clearTimeout(t);
    // The row count is fixed once the column starts to leave.
  }, [leaving]);
  const down = (it: OptionStackItem, e: PointerEvent<HTMLButtonElement>) => {
    releasedOff.current = false;
    pressedRect.current = e.currentTarget.getBoundingClientRect();
    if (e.button !== 0 || it.off) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    pressed.current = it.id;
    onPressStart?.(it.id);
  };
  const end = (how: 'up' | 'cancel') => () => {
    const id = pressed.current;
    pressed.current = null;
    pressedRect.current = null;
    if (id != null) onPressEnd?.(id, how);
  };
  return (
    <div className={styles.stack} data-stub="OptionStack" data-side={side} data-compact={compact || undefined} data-leaving={leaving || undefined} role="group" aria-label={label}
      style={{ '--n': items.length } as CSSProperties}>
      {items.map((it, i) => (
        <button
          key={it.id}
          type="button"
          className={styles.opt}
          style={{ '--i': i, '--o': items.length - 1 - i } as CSSProperties}
          data-hot={hot === it.id || undefined}
          data-off={it.off ? (onPickOff ? 'go' : '') : undefined}
          data-live={it.live || undefined}
          aria-label={it.label}
          aria-disabled={it.off ? true : undefined}
          title={compact ? [it.label, it.off].filter(Boolean).join('  ') : it.off}
          onClick={() => {
            if (releasedOff.current) return void (releasedOff.current = false);
            if (it.off) onPickOff?.(it.id);
            else onPick(it.id);
          }}
          onPointerDown={(e) => down(it, e)}
          onPointerUp={(e) => {
            const r = pressedRect.current ?? e.currentTarget.getBoundingClientRect();
            releasedOff.current = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            end(releasedOff.current ? 'cancel' : 'up')();
          }}
          onPointerCancel={end('cancel')}
          onLostPointerCapture={end('cancel')}
        >
          <span className={styles.plate} aria-hidden="true" />
          <span className={styles.ico} aria-hidden="true">
            <Icon name={it.icon} size={24} />
          </span>
          {!compact && <span className={styles.name}>{it.label}</span>}
        </button>
      ))}
      {note != null && !compact && (
        <div className={styles.note}>
          <Icon name="moonz" size={14} />
          {note}
        </div>
      )}
    </div>
  );
}

const ITEMS: OptionStackItem[] = [
  { id: 'chat', label: '对话', icon: 'g-chat' },
  { id: 'talk', label: '语音输入', icon: 'mic' },
  { id: 'look', label: '屏幕识读', icon: 'look' },
  { id: 'hide', label: '隐藏', icon: 'eye' },
];
const noop = () => undefined;

export const OptionStackDemos: Array<{ name: string; props: OptionStackProps }> = [
  { name: 'right', props: { items: ITEMS.slice(2), note: '免打扰到 15:30', label: '角色的按钮', onPick: noop } },
  { name: 'left', props: { items: ITEMS.slice(0, 2), side: 'left', onPick: noop } },
  { name: 'single', props: { items: ITEMS, onPick: noop } },
  { name: 'hot', props: { items: ITEMS, hot: 'talk', onPick: noop } },
  { name: 'recording', props: { items: [{ ...ITEMS[1]!, label: '录音中…松开发送', live: true }], onPick: noop } },
  { name: 'off', props: { items: [ITEMS[0]!, { ...ITEMS[1]!, off: '没有麦克风权限，点按前往设置' }, { ...ITEMS[2]!, off: '已关闭' }], onPick: noop, onPickOff: noop } },
  { name: 'compact', props: { items: ITEMS.slice(2), compact: true, onPick: noop } },
  { name: 'compact-left', props: { items: ITEMS.slice(0, 2), side: 'left', compact: true, hot: 'chat', onPick: noop } },
];
