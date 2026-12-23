import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { MODAL_ROOT_ID, useExitFade } from './overlay';
import styles from './Dialog.module.css';

export interface DialogProps {
  open: boolean;
  title: string;
  children?: ReactNode;
  footer?: ReactNode;
  onClose?: () => void;
  danger?: boolean;
  alarm?: string;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function tabStops(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((control) => control.tabIndex >= 0);
}

// The control pressed last: a field that blurred itself on Enter leaves activeElement at <body> when an overlay opens.
// Weakly: a control whose page has gone would otherwise keep that page's whole tree.
let lastPressed: WeakRef<HTMLElement> | null = null;
document.addEventListener(
  'pointerdown',
  (e) => {
    const control = e.target instanceof Element ? e.target.closest<HTMLElement>(`${FOCUSABLE}, [role="switch"]`) : null;
    lastPressed = control && new WeakRef(control);
  },
  true,
);

// Open overlays, newest last; only the last one answers Esc.
const openStack: object[] = [];

/**
 * Shared by Dialog, Sheet and the pages' own overlays: focuses the first control outside `[data-part="head"]` and InfoTips, on
 * mount, closes on Esc (only the topmost overlay, unless a child already handled it), returns focus on unmount. The returned handler
 * keeps Tab inside `panel`.
 */
export function useOverlayFocus(panel: RefObject<HTMLElement | null>, onClose: (() => void) | undefined) {
  const latest = useRef(onClose);
  latest.current = onClose;

  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const prev = active ?? lastPressed?.deref();
    const el = panel.current;
    const first = el && tabStops(el).find((n) => !n.closest('[data-part="head"], [data-stub="InfoTip"]'));
    (first ?? el)?.focus({ preventScroll: true });
    const self = {};
    openStack.push(self);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || openStack.at(-1) !== self) return;
      e.preventDefault();
      latest.current?.();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      openStack.splice(openStack.indexOf(self), 1);
      if (prev?.isConnected) prev.focus();
    };
  }, []);

  // React's and the DOM's key events alike: Sheet listens natively.
  return (e: Pick<globalThis.KeyboardEvent, 'key' | 'shiftKey' | 'target' | 'defaultPrevented' | 'preventDefault'>) => {
    if (e.key !== 'Tab' || !panel.current) return;
    // A nested overlay bubbles through this one in the React tree; it has already moved focus.
    if (e.defaultPrevented || !panel.current.contains(e.target as Node)) return;
    const list = tabStops(panel.current);
    e.preventDefault();
    if (list.length === 0) return;
    // A control reached by pointer can be outside the tab stops. Continue from its position in the DOM.
    if (e.shiftKey) list.reverse();
    const direction = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    const active = document.activeElement;
    const next = active && list.find((control) => active.compareDocumentPosition(control) & direction);
    const to = next ?? list[0]!;
    to.focus({ preventScroll: true });
    to.scrollIntoView({ block: 'nearest' });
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

function DialogBody({ title, children, footer, onClose, danger, alarm }: DialogProps) {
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
        if (e.target !== e.currentTarget) return;
        // The band spans the scrim's full width but takes no pointer: a press on it lands here.
        const band = panel.current?.querySelector('[data-part="band"]')?.getBoundingClientRect();
        if (band && e.clientY >= band.top && e.clientY <= band.bottom) return;
        onClose?.();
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
          <span className={styles.hatch} />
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
        </header>
        {children && (
          <div className={styles.body} data-part="body">
            {typeof children === 'string' ? <p>{children}</p> : children}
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
