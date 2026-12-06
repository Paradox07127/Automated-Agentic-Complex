import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { getBridge, type CharacterEntry, type ImportState } from '../../bridge';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { CharacterArt, Icon } from '../../ui';
import { HeadPick } from './charMotion';
import { pad2, Roster } from './Roster';
import styles from './HeadStrip.module.css';
import pop from './RosterPop.module.css';

export interface HeadStripProps {
  roster: CharacterEntry[];
  current: string;
  /** Target of a switch in progress. */
  pending: string | null;
  offline: boolean;
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  /** The heads, for charListIn. */
  listRef?: RefObject<HTMLDivElement | null>;
}

export interface CharKeysProps extends Omit<HeadStripProps, 'listRef'> {
  /** Absent when the shell cannot import packages; `folder` picks a folder where the picker cannot take both. */
  onImport?: ((folder?: boolean) => void) | undefined;
  /** A character package import running now. */
  run?: ImportState | null;
  /** Absent when the shell cannot uninstall packages. */
  onRemove?: ((c: CharacterProfile) => void) | undefined;
  /** Absent when the shell cannot export packages. */
  onExport?: ((c: CharacterProfile) => void) | undefined;
  bare: boolean;
  /** 只看模型. */
  onBare: (bare: boolean) => void;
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

/** 顶栏中间一排头像（每页都有）：点头像直接换人，当前那位黄圈加下方短黄条，桌面上那位左上蓝色小方标，损坏的包灰头像加橙色「!」；放不下时左右滑动、被截的一端渐隐。 */
export function HeadStrip(p: HeadStripProps) {
  const ownRow = useRef<HTMLDivElement>(null);
  const rowRef = p.listRef ?? ownRow;
  useSideScroll(rowRef);
  const ends = useFadeEnds(rowRef, p.roster.length);
  // The current head stays in view when the row scrolls.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const on = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!row || !on || row.scrollWidth <= row.clientWidth) return;
    // The row is the heads' offset parent.
    const left = on.offsetLeft;
    if (left < row.scrollLeft || left + on.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - (row.clientWidth - on.offsetWidth) / 2;
  }, [p.current]);
  const choosing = p.current === '';
  return (
    // In the shell's top bar, not a section part (no data-g): the row stays put while the panes switch under it.
    <div ref={rowRef} className={styles.heads} role="group" aria-label="角色头像" data-heads="" data-fade={ends}>
      {p.roster.map((c) => {
        const on = c.id === p.current;
        return (
          <Cell
            key={c.id}
            label={c.name}
            current={on}
            target={p.pending === c.id}
            bad={c.damaged === true}
            disabled={c.damaged || p.pending != null || (((p.offline && !choosing) || p.importing) && !on)}
            title={c.damaged ? '角色包损坏，可重新导入修复' : p.pending != null ? '正在切换' : on ? `${c.name} │ 当前`
              : p.offline && !choosing ? '角色未运行' : p.importing ? '导入中' : `切换到 ${c.name}`}
            onClick={() => !on && p.onPick(c)}
          >
            {on && <HeadPick />}
            <span className={styles.face}>
              <CharacterArt src={c.head} kind="head" w={34} h={34} fallback={<Icon name="user" size={16} />} />
            </span>
            {c.active && <span className={styles.desk} aria-hidden="true" />}
            {c.damaged && (
              <span className={styles.bad} aria-hidden="true">
                !
              </span>
            )}
          </Cell>
        );
      })}
    </div>
  );
}

/** 总览左下两个键：圆形「只看模型」（只留它和舞台，镜头回正面）和方形九宫格「角色管理」（全部角色、导出、卸载、导入，向上弹出）。 */
export function CharKeys(p: CharKeysProps) {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const rosterKey = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !boxRef.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={boxRef} className={styles.keys} data-g="bottomMenu" data-char-keys="" data-bare={p.bare || undefined}>
      <button
        type="button"
        className={styles.bareKey}
        aria-label="隐藏界面"
        aria-pressed={p.bare}
        title={p.bare ? '显示界面' : '只看模型'}
        onClick={() => (setOpen(false), p.onBare(!p.bare))}
      >
        <Icon name="eye" size={16} />
      </button>
      <button
        ref={rosterKey}
        type="button"
        className={styles.gridKey}
        aria-label="角色管理"
        title="角色管理"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="grid" size={16} />
      </button>
      {open && (
        <div className={pop.pop} role="dialog" aria-label="全部角色">
          <div className={pop.popHd}>
            全部角色
            <span className={pop.popN} aria-hidden="true">
              {pad2(p.roster.length)}
            </span>
          </div>
          <Roster
            characters={p.roster}
            current={p.current}
            pending={p.pending}
            offline={p.offline}
            importing={p.importing}
            onPick={(c) => (setOpen(false), c.id !== p.current && p.onPick(c))}
            {...(p.onImport ? { onImport: () => (setOpen(false), p.onImport?.()) } : {})}
            {...(p.onImport && !getBridge().capabilities.filesOrFolderPicker ? { onImportFolder: () => (setOpen(false), p.onImport?.(true)) } : {})}
            {...(p.onRemove ? { onRemove: (c: CharacterProfile) => {
              // The row disappears before confirmation opens. Give the dialog a connected return target.
              rosterKey.current?.focus({ preventScroll: true });
              setOpen(false);
              p.onRemove?.(c);
            } } : {})}
            {...(p.onExport ? { onExport: (c: CharacterProfile) => (setOpen(false), p.onExport?.(c)) } : {})}
          />
        </div>
      )}
      {!open && p.run && (
        <div className={styles.run}>
          <ImportRun state={p.run} />
        </div>
      )}
    </div>
  );
}

interface CellProps {
  label: string;
  current?: boolean;
  target?: boolean;
  bad: boolean;
  disabled: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}

/** A head in the row. */
function Cell(c: CellProps) {
  return (
    <button
      type="button"
      className={styles.head}
      data-g="root"
      aria-label={c.label}
      aria-current={c.current ? 'true' : undefined}
      data-target={c.target || undefined}
      data-bad={c.bad || undefined}
      disabled={c.disabled}
      title={c.title}
      onClick={c.onClick}
    >
      {c.children}
    </button>
  );
}
