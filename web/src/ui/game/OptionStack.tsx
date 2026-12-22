import { useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { fxCalm } from '../fx/motion';
import { Icon, type IconName } from '../Icon';
import { KitGlyph } from './KitGlyph';
import styles from './OptionStack.module.css';

/** The game sprites a row takes (board .d-opt), at the board's width × height, and the line icon drawn without the sprites. */
const ROW_SPRITE = {
  sns_icon_chat: [22, 22, 'bolt'],
  icon_profile_voice: [30, 32, 'mic'],
  icon_settings_video: [20, 20, 'look'],
} as const satisfies Record<string, readonly [number, number, IconName]>;

export type OptionSprite = keyof typeof ROW_SPRITE;

const isSprite = (name: string): name is OptionSprite => Object.hasOwn(ROW_SPRITE, name);

/** A row's leave and the stagger between rows, as OptionStack.module.css plays them. */
const OUT_MS = 167;
const STAGGER_MS = 40;

/** 选项列的一行。 */
export interface OptionStackItem {
  id: string;
  label: string;
  /** 线框图标，或游戏贴图名（有贴图时画贴图） */
  icon: IconName | OptionSprite;
  /** 做不了的原因：整行变暗，原因进悬停提示，点了不触发 */
  off?: string;
  /** 正在进行（在录音）：图标落在红色圆底上、闪 */
  live?: boolean;
}

/** 交互选项列（游戏对话选项）：竖排的行，每行一块深色底板，朝她的一端是半圆、图标在半圆里，另一端渐隐；有游戏贴图时是对话选项原件（描边条加 80% 深底），指到的一行整条变白、字变深，左边一枚黄三角来回轻推；没有贴图时悬停加白描边、按下变暗下沉。收起时各行向外滑 30 px 淡出。side=left 时镜像。紧凑款是只留图标的圆键，名字进悬停提示。 */
export interface OptionStackProps {
  items: readonly OptionStackItem[];
  /** 列在她哪一侧：right（默认）半圆在左、往右渐隐，left 镜像 */
  side?: 'left' | 'right';
  /** 紧凑款：只留图标的圆键 */
  compact?: boolean;
  /** 列尾的一行状态（「免打扰到 15:30」） */
  note?: ReactNode;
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

export function OptionStack({ items, side = 'right', compact, note, onPick, onPickOff, onPressStart, onPressEnd, leaving, onLeft }: OptionStackProps) {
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
    e.currentTarget.setPointerCapture(e.pointerId);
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
    <div className={styles.stack} data-stub="OptionStack" data-side={side} data-compact={compact || undefined} data-leaving={leaving || undefined} role="group"
      style={{ '--n': items.length } as CSSProperties}>
      {items.map((it, i) => (
        <button
          key={it.id}
          type="button"
          className={styles.opt}
          style={{ '--i': i, '--o': items.length - 1 - i } as CSSProperties}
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
            // Only a row that took the pointer gets the click after a release off it; any other press ends in no click here.
            releasedOff.current = pressed.current != null && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
            end(releasedOff.current ? 'cancel' : 'up')();
          }}
          onPointerCancel={end('cancel')}
          onLostPointerCapture={end('cancel')}
        >
          <span className={styles.plate} aria-hidden="true" />
          <span className={styles.ico} data-sprite={isSprite(it.icon) || undefined} aria-hidden="true">
            {isSprite(it.icon) ? <KitGlyph name={it.icon} size={ROW_SPRITE[it.icon][0]} height={ROW_SPRITE[it.icon][1]} plain={<Icon name={ROW_SPRITE[it.icon][2]} size={24} />} /> : <Icon name={it.icon} size={24} />}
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
