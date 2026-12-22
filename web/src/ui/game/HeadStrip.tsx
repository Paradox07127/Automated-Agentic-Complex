import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CharacterArt } from '../CharacterArt';
import { pageKeysOff } from '../overlay';
import { FormationMark } from './FormationMark';
import styles from './HeadStrip.module.css';

/** 头像条里的一位 */
export interface HeadStripHead {
  id: string;
  name: string;
  /** 头像图地址 */
  head?: string | undefined;
  /** 在用（在桌面上）：右上角挂编队标 */
  inUse?: boolean;
  /** 角色包损坏：灰头像加橙色「!」，不能选 */
  damaged?: boolean;
  /** 读屏名称，默认名字 */
  ariaLabel?: string;
}

/** 一排圆头像（顶栏中间，46 px 头像）：不写名字；当前那位全亮、2 px 白圈、底下黄线，其余压暗、细白圈；在用的那位右上角挂编队标；切换目标转圈，切换中谁都不能点；角色未运行、导入中只能看不能换；放不下时左右滑动、被截的一端渐隐；可在末尾加一个虚线圈添加位。 */
export interface HeadStripProps {
  /** 整排的读屏名称 */
  label: string;
  heads: HeadStripHead[];
  /** 当前那位；空串或 null 是还没选人（这时未运行也能选） */
  current: string | null;
  /** 正在切换到的那位 */
  pending?: string | null;
  /** 角色没在运行：不能换人 */
  offline?: boolean;
  /** 正在导入角色包：不能换人 */
  importing?: boolean;
  /** 页签式：当前那位是选中的页签，← → Home End 换人；否则是一组按钮，当前那位 aria-current */
  tabs?: boolean;
  /** Q / E 前后换人，跳过不能选的；输入框里、弹层开着时不响应 */
  keys?: boolean;
  onPick: (id: string) => void;
  /** 右键某个头像 */
  onMenu?: (id: string, at: { x: number; y: number }) => void;
  /** 末尾的添加位；disabled 时悬停提示是 reason */
  add?: { label: string; onClick: () => void; disabled?: boolean; reason?: string | undefined };
  /** 整排的元素，给在它上面播的动效 */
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

/** Scrolls the current head to the row's middle when it is out of view. */
function revealCurrent(row: HTMLElement) {
  const on = row.querySelector<HTMLElement>('[data-current]');
  if (!on || row.scrollWidth <= row.clientWidth) return;
  // The row is the heads' offset parent.
  const left = on.offsetLeft;
  if (left < row.scrollLeft || left + on.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - (row.clientWidth - on.offsetWidth) / 2;
}

/** Which ends of the row have heads scrolled past them; those ends fade. A resized row also brings the current head back into view. */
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
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            revealCurrent(el);
            read();
          });
    ro?.observe(el);
    el.addEventListener('scroll', read, { passive: true });
    return () => {
      ro?.disconnect();
      el.removeEventListener('scroll', read);
    };
  }, [row, count]);
  return ends;
}

/** Whether a head can be picked now and what its tooltip says: a damaged pack never; no switch while one runs, an import runs or she is
 *  not running, unless no one is chosen yet. The character page's lists and menus read it too. */
export function headState(h: Pick<HeadStripHead, 'id' | 'name' | 'damaged'>, p: Pick<HeadStripProps, 'current' | 'pending' | 'offline' | 'importing'>, t: TFunction<'game'>) {
  const on = h.id === p.current;
  const choosing = !p.current;
  const pending = p.pending ?? null;
  return {
    on,
    disabled: h.damaged === true || pending != null || (((p.offline === true && !choosing) || p.importing === true) && !on),
    title: h.damaged ? t('headStrip.damaged') : pending != null ? t('headStrip.switching') : on ? t('headStrip.current', { name: h.name })
      : p.offline && !choosing ? t('headStrip.notRunning') : p.importing ? t('headStrip.importing') : t('headStrip.switchTo', { name: h.name }),
  };
}

export function HeadStrip(p: HeadStripProps) {
  const { t } = useTranslation('game');
  const ownRow = useRef<HTMLDivElement>(null);
  const rowRef = p.listRef ?? ownRow;
  useSideScroll(rowRef);
  const ends = useFadeEnds(rowRef, p.heads.length + (p.add ? 1 : 0));
  const pending = p.pending ?? null;
  const states = p.heads.map((h) => headState(h, p, t));

  // The current head stays in view when the row scrolls.
  const ids = p.heads.map((h) => h.id).join('\n');
  useLayoutEffect(() => {
    if (rowRef.current) revealCurrent(rowRef.current);
  }, [p.current, ids]);

  const latest = useRef({ heads: p.heads, states, current: p.current, onPick: p.onPick });
  latest.current = { heads: p.heads, states, current: p.current, onPick: p.onPick };
  useEffect(() => {
    if (!p.keys) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if ((k !== 'q' && k !== 'e') || pageKeysOff(e)) return;
      const { heads, states: s, current, onPick } = latest.current;
      const at = heads.findIndex((h) => h.id === current);
      const n = heads.length;
      if (at < 0) return;
      for (let i = 1; i < n; i++) {
        const j = (at + (k === 'e' ? i : n - i)) % n;
        if (s[j]?.disabled) continue;
        // The shell's command bar steps page tabs on the same keys; this one is handled.
        e.preventDefault();
        onPick(heads[j]!.id);
        return;
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [p.keys]);

  const at = p.heads.findIndex((h) => h.id === p.current);
  const enabled = states.flatMap((s, i) => (s.disabled ? [] : [i]));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!(e.target as Element).closest('[data-head]')) return;
    const after = enabled.find((i) => i > at) ?? enabled[0];
    const before = enabled.findLast((i) => i < at) ?? enabled.at(-1);
    const step: Record<string, number | undefined> = { ArrowRight: after, ArrowLeft: before, Home: enabled[0], End: enabled.at(-1) };
    if (!p.tabs || !Object.hasOwn(step, e.key)) return;
    e.preventDefault();
    const j = step[e.key];
    if (j === undefined || j === at) return;
    p.onPick(p.heads[j]!.id);
    rowRef.current?.querySelectorAll<HTMLElement>('[data-head]')[j]?.focus();
  };

  return (
    <div ref={rowRef} className={styles.heads} role={p.tabs ? 'tablist' : 'group'} aria-label={p.label} data-stub="HeadStrip" data-fade={ends} onKeyDown={onKeyDown}>
      {p.heads.map((h, i) => {
        const s = states[i]!;
        return (
          <button
            key={h.id}
            type="button"
            className={styles.head}
            data-head={h.id}
            data-g="root"
            role={p.tabs ? 'tab' : undefined}
            aria-selected={p.tabs ? s.on : undefined}
            aria-current={!p.tabs && s.on ? 'true' : undefined}
            tabIndex={p.tabs ? (i === (at >= 0 ? at : (enabled[0] ?? 0)) ? 0 : -1) : undefined}
            aria-label={h.ariaLabel ?? h.name}
            title={s.title}
            data-current={s.on || undefined}
            data-in-use={h.inUse || undefined}
            data-pending={pending === h.id || undefined}
            data-damaged={h.damaged || undefined}
            disabled={s.disabled}
            onClick={() => !s.on && p.onPick(h.id)}
            onContextMenu={
              p.onMenu &&
              ((e) => {
                e.preventDefault();
                p.onMenu?.(h.id, { x: e.clientX, y: e.clientY });
              })
            }
          >
            <span className={styles.face}>
              <CharacterArt src={h.head} name={h.name} kind="head" w={46} h={46} />
            </span>
            {pending === h.id && <span className={styles.spin} aria-hidden="true" />}
            {h.inUse && (
              <span className={styles.mark} data-mark="in-use" aria-hidden="true">
                <FormationMark />
              </span>
            )}
            {h.damaged && (
              <span className={styles.bad} aria-hidden="true">
                !
              </span>
            )}
          </button>
        );
      })}
      {p.add && (
        <button
          type="button"
          className={styles.add}
          aria-label={p.add.label}
          title={(p.add.disabled && p.add.reason) || p.add.label}
          disabled={p.add.disabled}
          onClick={p.add.onClick}
        >
          <span className={styles.plus} aria-hidden="true">
            +
          </span>
        </button>
      )}
    </div>
  );
}
