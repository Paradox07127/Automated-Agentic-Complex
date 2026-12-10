import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { CharacterArt, Icon } from '../../ui';
import { StatusLamp } from '../../ui/game';
import styles from './HeadBar.module.css';

export interface HeadBarHead {
  id: string;
  name: string;
  /** Head art URL. */
  head?: string | undefined;
  /** On the desktop now: a green dot on the head's upper right edge. */
  using: boolean;
  /** Target of a switch in progress: a turning ring. */
  target?: boolean;
  /** A damaged package: the head greyed with an orange 「!」. */
  bad?: boolean;
  disabled?: boolean;
  /** Tooltip, else the name. */
  title?: string;
  /** Screen reader name, else the name. */
  ariaLabel?: string;
}

export interface HeadBarProps {
  /** The row's screen reader name. */
  label: string;
  heads: HeadBarHead[];
  /** The head the page shows: lit with a ring, the rest dimmed. */
  viewed: string | null;
  /** A tablist whose viewed head is the selected tab (←→ Home End pick); else a group of buttons, the viewed one aria-current. */
  tabs?: boolean;
  onPick: (id: string) => void;
  /** Right click on a head. */
  onMenu?: (id: string, at: { x: number; y: number }) => void;
  /** The row element, for clips played on it. */
  listRef?: RefObject<HTMLDivElement | null>;
}

/** A drag further than this scrolls the row instead of picking the head under the pointer. */
const DRAG = 4;

/** Scrolls the row sideways: a mouse wheel's vertical turn, and a drag with the pointer. */
function useSideScroll(row: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaX !== 0 || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    let from: { x: number; left: number; id: number } | null = null;
    let dragged = false;
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || el.scrollWidth <= el.clientWidth) return;
      from = { x: e.clientX, left: el.scrollLeft, id: e.pointerId };
      dragged = false;
    };
    const move = (e: PointerEvent) => {
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x;
      if (!dragged && Math.abs(dx) < DRAG) return;
      if (!dragged) el.setPointerCapture(e.pointerId);
      dragged = true;
      el.scrollLeft = from.left - dx;
    };
    const up = () => {
      from = null;
    };
    // The click that ends a drag is not a pick.
    const click = (e: MouseEvent) => {
      if (!dragged) return;
      dragged = false;
      e.stopPropagation();
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('click', click, true);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('click', click, true);
    };
  }, [row]);
}

/** Which ends of the row have heads scrolled past them; those ends fade. */
function useFadeEnds(row: RefObject<HTMLDivElement | null>, count: number) {
  const [ends, setEnds] = useState<'start' | 'end' | 'both' | undefined>();
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const read = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEnds(start && end ? 'both' : start ? 'start' : end ? 'end' : undefined);
    };
    read();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    ro?.observe(el);
    el.addEventListener('scroll', read, { passive: true });
    return () => {
      ro?.disconnect();
      el.removeEventListener('scroll', read);
    };
  }, [row, count]);
  return ends;
}

/** 顶栏中间一排圆头像（对话页、角色页、MMD 页共用）：不写名字；正在看的那位全亮带细圈、其余压暗，在桌面上的那位右上角绿点，切换目标转圈，损坏的包灰头像加橙色「!」；放不下时左右滑动、被截的一端渐隐。 */
export function HeadBar(p: HeadBarProps) {
  const ownRow = useRef<HTMLDivElement>(null);
  const rowRef = p.listRef ?? ownRow;
  useSideScroll(rowRef);
  const ends = useFadeEnds(rowRef, p.heads.length);
  // The viewed head stays in view when the row scrolls.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const on = row?.querySelector<HTMLElement>('[data-viewed]');
    if (!row || !on || row.scrollWidth <= row.clientWidth) return;
    // The row is the heads' offset parent.
    const left = on.offsetLeft;
    if (left < row.scrollLeft || left + on.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - (row.clientWidth - on.offsetWidth) / 2;
  }, [p.viewed]);
  const at = p.heads.findIndex((h) => h.id === p.viewed);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = p.heads.length;
    const step: Record<string, number> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: n - 1 };
    const to = step[e.key];
    if (!p.tabs || to === undefined || n === 0) return;
    e.preventDefault();
    const j = (to + n) % n;
    const next = p.heads[j];
    if (!next) return;
    p.onPick(next.id);
    rowRef.current?.querySelectorAll<HTMLElement>('[data-head]')[j]?.focus();
  };
  return (
    // In the shell's top bar, not a section part (no data-g): the row stays put while the panes switch under it.
    <div ref={rowRef} className={styles.heads} role={p.tabs ? 'tablist' : 'group'} aria-label={p.label} data-heads="" data-fade={ends} onKeyDown={onKeyDown}>
      {p.heads.map((h, i) => {
        const on = h.id === p.viewed;
        return (
          <button
            key={h.id}
            type="button"
            className={styles.head}
            data-g="root"
            data-head={h.id}
            role={p.tabs ? 'tab' : undefined}
            aria-selected={p.tabs ? on : undefined}
            aria-current={!p.tabs && on ? 'true' : undefined}
            tabIndex={p.tabs ? (i === Math.max(0, at) ? 0 : -1) : undefined}
            aria-label={h.ariaLabel ?? h.name}
            title={h.title ?? h.name}
            data-viewed={on || undefined}
            data-using={h.using || undefined}
            data-target={h.target || undefined}
            data-bad={h.bad || undefined}
            disabled={h.disabled}
            onClick={() => !on && p.onPick(h.id)}
            onContextMenu={
              p.onMenu &&
              ((e) => {
                e.preventDefault();
                p.onMenu?.(h.id, { x: e.clientX, y: e.clientY });
              })
            }
          >
            <span className={styles.face}>
              <CharacterArt src={h.head} kind="head" w={44} h={44} fallback={<Icon name="user" size={20} />} />
            </span>
            {h.target && <span className={styles.spin} aria-hidden="true" />}
            {h.using && (
              <span className={styles.dot} data-dot="using" aria-hidden="true">
                <StatusLamp state="running" />
              </span>
            )}
            {h.bad && (
              <span className={styles.bad} aria-hidden="true">
                !
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
