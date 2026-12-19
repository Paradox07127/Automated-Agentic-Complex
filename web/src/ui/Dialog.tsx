import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { IconBtn } from './IconBtn';
import { MODAL_ROOT_ID, useExitFade } from './overlay';
import styles from './Dialog.module.css';

/** 居中对话框：模糊遮罩上一条通栏白带，内容宽 560，居中标题、正文、固定底栏；焦点陷阱，Esc 关闭，关闭后焦点回到触发处。 */
export interface DialogProps {
  /** 是否打开 */
  open: boolean;
  /** 标题 */
  title: string;
  /** 正文，过长时在正文区滚动 */
  children?: ReactNode;
  /** 底栏按钮，次要在前、主操作在后 */
  footer?: ReactNode;
  /** Esc、关闭按钮或点遮罩 */
  onClose?: () => void;
  /** 点遮罩不关闭，只留 Esc 和关闭按钮 */
  keepOnScrim?: boolean;
  /** 主操作是删除这类危险操作：顶上三色条换成红条 */
  danger?: boolean;
  /** 不可撤销的确认：白带顶上一条红色警示条，写这句话 */
  alarm?: string;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function tabStops(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((control) => control.tabIndex >= 0);
}

// WebKit does not focus a clicked button, so activeElement at open time can be <body>; remember the pressed control instead.
let lastPressed: HTMLElement | null = null;
if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    (e) => {
      lastPressed = e.target instanceof Element ? e.target.closest<HTMLElement>(`${FOCUSABLE}, [role="switch"]`) : null;
    },
    true,
  );
}

// Open overlays, newest last; only the last one answers Esc.
const openStack: object[] = [];

/**
 * Shared by Dialog, Sheet and the pages' own overlays: focuses `initial`'s pick, else the first control outside `[data-part="head"]` and InfoTips, on
 * mount, closes on Esc (only the topmost overlay, unless a child already handled it), returns focus on unmount. The returned handler
 * keeps Tab inside `panel`.
 */
export function useOverlayFocus(panel: RefObject<HTMLElement | null>, onClose: (() => void) | undefined,
  initial?: (panel: HTMLElement) => HTMLElement | null) {
  const latest = useRef(onClose);
  latest.current = onClose;

  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const prev = active ?? lastPressed;
    const el = panel.current;
    const first = el && (initial?.(el) ?? tabStops(el).find((n) => !n.closest('[data-part="head"], [data-stub="InfoTip"]')));
    (first ?? el)?.focus({ preventScroll: true });
    const self = {};
    openStack.push(self);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || openStack.at(-1) !== self) return;
      e.preventDefault();
      latest.current?.();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      openStack.splice(openStack.indexOf(self), 1);
      if (prev?.isConnected) prev.focus();
    };
    // Mount-only: focus once when the overlay opens.
  }, []);

  // React's and the DOM's key events alike: Sheet listens natively.
  return (e: Pick<globalThis.KeyboardEvent, 'key' | 'shiftKey' | 'target' | 'defaultPrevented' | 'preventDefault'>) => {
    if (e.key !== 'Tab' || !panel.current) return;
    // A nested overlay bubbles through this one in the React tree; it has already moved focus.
    if (e.defaultPrevented || !panel.current.contains(e.target as Node)) return;
    const list = tabStops(panel.current);
    e.preventDefault();
    if (list.length === 0) return;
    // Move focus ourselves on every Tab: WebKit's default order skips buttons and would leave the overlay.
    // A control reached by pointer can be outside the tab stops. Continue from its position in the DOM.
    if (e.shiftKey) list.reverse();
    const direction = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    const active = document.activeElement;
    const next = active && list.find((control) => active.compareDocumentPosition(control) & direction);
    (next ?? list[0])?.focus({ preventScroll: true });
  };
}

/** Portals into the shell's modal mount point; the catalog ([data-modal-inline]) and windows without one render in place. */
export function OverlayPortal({ children }: { children: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [host, setHost] = useState<HTMLElement | null | undefined>(undefined);
  useLayoutEffect(() => {
    const a = anchor.current;
    setHost(a && !a.closest('[data-modal-inline]') ? document.getElementById(MODAL_ROOT_ID) : null);
  }, []);
  if (host === undefined) return <span ref={anchor} hidden />;
  return host ? createPortal(children, host) : <>{children}</>;
}

export function Dialog(props: DialogProps) {
  return props.open ? (
    <OverlayPortal>
      <DialogBody {...props} />
    </OverlayPortal>
  ) : null;
}

function DialogBody({ title, children, footer, onClose, keepOnScrim, danger, alarm }: DialogProps) {
  const { t } = useTranslation();
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const alarmId = useId();
  const trap = useOverlayFocus(panel, onClose);
  useExitFade(scrim);
  return (
    <div
      ref={scrim}
      className={styles.scrim}
      data-stub="Dialog"
      onMouseDown={(e) => {
        if (!keepOnScrim && e.target === e.currentTarget) onClose?.();
      }}
    >
      {/* The band is white in both themes, so its content reads light-theme tokens. */}
      <div
        ref={panel}
        role={alarm ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={alarm ? alarmId : undefined}
        tabIndex={-1}
        data-theme="light"
        data-danger={danger || undefined}
        data-alarm={alarm ? '' : undefined}
        className={styles.panel}
        onKeyDown={trap}
      >
        <span className={styles.band} data-part="band" aria-hidden="true">
          <span className={styles.tri} />
        </span>
        {alarm && (
          <p id={alarmId} className={styles.alarm} data-part="alarm">
            {alarm}
          </p>
        )}
        <header className={styles.head} data-part="head">
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
          <span className={styles.close}>
            <IconBtn icon="close" label={t('actions.close')} size="sm" onClick={onClose} />
          </span>
        </header>
        {children && (
          <div className={styles.body} data-part="body">
            {children}
          </div>
        )}
        {footer && (
          <footer className={styles.foot} data-part="foot">
            {footer}
          </footer>
        )}
      </div>
    </div>
  );
}
