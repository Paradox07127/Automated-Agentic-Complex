import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../ui/Icon';
import { Foot } from './TimerLine';
import type { CollapseTimer } from './useCollapse';
import styles from './HeadBubble.module.css';

/** The three things the bubble says, in one shape. */
export type BubbleKind = 'speech' | 'error' | 'notice';

/** The card's corner radius and its tail: 16 wide at the base, 12 out; beside her it leaves 20 below the card's top. */
const R = 16;
const TAIL_W = 16;
const TAIL_H = 12;
const TAIL_TOP = 20;
/** Where the 22 px ✕ goes: its centre on the corner's arc at 45°, so half of it reaches out past the corner. */
const X_AT = R * (1 - Math.SQRT1_2) - 11;

interface HeadBubbleProps {
  kind: BubbleKind;
  /** The edge the tail leaves from, toward her head; none while she is not there to point at. */
  tail: 'left' | 'right' | 'top' | 'bottom' | null;
  /** The card's width: a one-row text's own, else 320. */
  width: number;
  /** What the text is: a new key fades the text in while the card stays. */
  textKey: string;
  /** Shown on hover only, under the card: 回复 · 停止 · the votes. */
  acts: ReactNode;
  /** ✕, on the card's top right corner, on hover only. */
  close: ReactNode;
  /** The next steps an error always shows. */
  one: ReactNode;
  timer: CollapseTimer | null;
  /** Her voice plays: a wave takes the time line's place. */
  speaking: boolean;
  /** The pointer is on the card or its actions, by the mouse or native's pointer: the actions and ✕ show. */
  hovered: boolean;
  children: ReactNode;
}

/**
 * The bubble beside her head (the game's headlabel): one path draws the rounded card and its tail toward her head, fill and
 * inner rim together; the kind's row for an error, the actions on hover under it and a 2 px time
 * line along the bottom edge, below the text. The whole card drags the panel; native lets a press without travel click.
 */
export function HeadBubble({ kind, tail, width, textKey, acts, close, one, timer, speaking, hovered, children }: HeadBubbleProps) {
  const { t: tr } = useTranslation('common');
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setSize((s) => (s.w === el.offsetWidth && s.h === el.offsetHeight ? s : { w: el.offsetWidth, h: el.offsetHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Keyboard focus inside shows the actions too.
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;

  // Inset half a pixel so the 1 px stroke falls inside the card.
  const l = 0.5, t = 0.5, r = size.w - 0.5, b = size.h - 0.5, cx = size.w / 2, k = R - 0.5;
  const ty = TAIL_TOP + TAIL_W / 2;
  const d = [
    `M${l + k} ${t}`,
    tail === 'top' && `L${cx - TAIL_W / 2} ${t}L${cx} ${t - TAIL_H}L${cx + TAIL_W / 2} ${t}`,
    `L${r - k} ${t}A${k} ${k} 0 0 1 ${r} ${t + k}`,
    tail === 'right' && `L${r} ${TAIL_TOP}L${r + TAIL_H} ${ty}L${r} ${TAIL_TOP + TAIL_W}`,
    `L${r} ${b - k}A${k} ${k} 0 0 1 ${r - k} ${b}`,
    tail === 'bottom' && `L${cx + TAIL_W / 2} ${b}L${cx} ${b + TAIL_H}L${cx - TAIL_W / 2} ${b}`,
    `L${l + k} ${b}A${k} ${k} 0 0 1 ${l} ${b - k}`,
    tail === 'left' && `L${l} ${TAIL_TOP + TAIL_W}L${l - TAIL_H} ${ty}L${l} ${TAIL_TOP}`,
    `L${l} ${t + k}A${k} ${k} 0 0 1 ${l + k} ${t}Z`,
  ].filter(Boolean).join('');

  return (
    <div
      ref={ref}
      className={styles.bubble}
      style={{ width }}
      data-region=""
      data-drag=""
      data-glass=""
      data-bubble=""
      data-kind={kind}
      data-tail={tail ?? undefined}
      data-speaking={speaking ? '' : undefined}
      data-open={open ? '' : undefined}
      onFocus={() => setFocused(true)}
      onBlur={(e) => setFocused(e.currentTarget.contains(e.relatedTarget))}
    >
      {size.w > 0 && (
        <svg className={styles.shape} aria-hidden="true">
          <path d={d} />
        </svg>
      )}
      {kind === 'error' && (
        <p className={styles.kind} data-k={kind}>
          <Icon name="warn" size={14} />
          {tr('status.error')}
        </p>
      )}
      <div key={textKey} className={styles.body}>{children}</div>
      {one && <div className={styles.one}>{one}</div>}
      <Foot speaking={speaking} timer={timer} styles={styles} />
      {close && <div className={styles.close} style={{ top: X_AT, right: X_AT }}>{close}</div>}
      {/* Shown, the row with its gap to the card is one region, so the pointer crosses into it without leaving the panel. */}
      {acts && <div className={styles.acts} data-region={open ? '' : undefined}>{acts}</div>}
    </div>
  );
}
