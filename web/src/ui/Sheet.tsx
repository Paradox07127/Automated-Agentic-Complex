import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { IconBtn } from './IconBtn';
import { OverlayPortal, useOverlayFocus } from './Dialog';
import { useExitFade } from './overlay';
import styles from './Sheet.module.css';

/** 右侧抽屉：补充信息，宽 360、420、480、560 或 640（宽两档不超过窗口减 48）；焦点陷阱，Esc 关闭，关闭后焦点回到触发处。给了 dockFrom 时，窗口够宽就在页面里常驻成右栏。 */
export interface SheetProps {
  /** 是否打开 */
  open: boolean;
  /** 标题；head 不是 title 时只给读屏 */
  title: ReactNode;
  /** 宽度，默认 360；560、640 在窄窗口里不超过窗口减 48 */
  width?: 360 | 420 | 480 | 560 | 640;
  /** 内容，过长时在抽屉内滚动 */
  children?: ReactNode;
  /** Esc、关闭按钮或点遮罩 */
  onClose?: () => void;
  /** 头部：title 标题加关闭键（默认）；close 只有关闭键；none 不画，内容自带头 */
  head?: 'title' | 'close' | 'none';
  /** 窗口至少这么宽（px）时，在原处常驻成右栏：不遮罩、不抢焦点，不看 open */
  dockFrom?: number;
  /** 关闭键的读屏名称和 tooltip，默认「关闭」 */
  closeLabel?: string;
}

/** A string title names the drawer directly; a node names it through the element that shows it. */
function named(title: ReactNode, id: string, shown: boolean) {
  if (typeof title === 'string') return { label: { 'aria-label': title }, hidden: null };
  return { label: { 'aria-labelledby': id }, hidden: shown ? null : <span id={id} hidden>{title}</span> };
}

function useMinWidth(px: number | undefined): boolean {
  const query = px == null ? null : `(min-width: ${px}px)`;
  const [wide, setWide] = useState(() => (query ? (window.matchMedia?.(query).matches ?? true) : false));
  useEffect(() => {
    const mq = query ? window.matchMedia?.(query) : undefined;
    if (!mq) return;
    const changed = () => setWide(mq.matches);
    changed();
    mq.addEventListener('change', changed);
    return () => mq.removeEventListener('change', changed);
  }, [query]);
  return wide;
}

export function Sheet(props: SheetProps) {
  const docked = useMinWidth(props.dockFrom);
  const titleId = useId();
  // The children live in one element of their own that each form's body takes in, so crossing dockFrom keeps them mounted.
  const [host] = useState(() => document.createElement('div'));
  const take = useCallback((el: HTMLDivElement | null) => void el?.appendChild(host), [host]);
  // Keyed so it is kept across the two forms' orders.
  const children = docked || props.open ? createPortal(props.children, host, 'body') : null;
  if (docked) {
    const { label, hidden } = named(props.title, titleId, (props.head ?? 'title') === 'title');
    return (
      <>
        {children}
        <aside className={styles.dock} data-stub="Sheet" data-docked="" data-width={props.width ?? 360} {...label}>
          <Head {...props} titleId={titleId} />
          {hidden}
          <div className={styles.body} ref={take} />
        </aside>
      </>
    );
  }
  // The panel comes first, so on close its exit copy is taken before the children leave the host.
  return (
    <>
      {props.open && (
        <OverlayPortal>
          <SheetBody {...props} take={take} />
        </OverlayPortal>
      )}
      {children}
    </>
  );
}

function Head({ title, head = 'title', onClose, titleId, closeLabel }: SheetProps & { titleId?: string }) {
  const { t } = useTranslation();
  if (head === 'none') return null;
  return (
    <header className={styles.head} data-part="head" data-head={head}>
      {head === 'title' && (
        <h2 id={titleId} className={styles.title}>
          {title}
        </h2>
      )}
      <IconBtn icon="close" label={closeLabel ?? t('actions.close')} size="sm" onClick={onClose} />
    </header>
  );
}

function SheetBody(props: SheetProps & { take: (el: HTMLDivElement | null) => void }) {
  const { title, width = 360, take, onClose, head = 'title' } = props;
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const titleId = useId();
  const trap = useOverlayFocus(panel, onClose);
  useExitFade(scrim);
  // A native listener: the children's keys reach the panel in the DOM, not through it in the React tree.
  useEffect(() => {
    const el = panel.current;
    el?.addEventListener('keydown', trap);
    return () => el?.removeEventListener('keydown', trap);
  });
  const { label, hidden } = head === 'title' ? { label: { 'aria-labelledby': titleId }, hidden: null } : named(title, titleId, false);
  return (
    <div
      ref={scrim}
      className={styles.scrim}
      data-stub="Sheet"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <aside
        ref={panel}
        role="dialog"
        aria-modal="true"
        {...label}
        tabIndex={-1}
        className={styles.panel}
        data-width={width}
      >
        <Head {...props} titleId={titleId} />
        {hidden}
        <div className={styles.body} ref={take} />
      </aside>
    </div>
  );
}
