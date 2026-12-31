import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useExitFade } from './overlay';
import styles from './InfoTip.module.css';

/** The open tip in <body>; it mounts per opening, so its exit plays once it closes. */
function OpenTip({ tip, children }: { tip: RefObject<HTMLElement | null>; children: ReactNode }) {
  useExitFade(tip);
  return createPortal(children, document.body);
}

const TIP_MAX = 275;

/** The dark tip beside `anchor` while it is hovered or focused: `props` go on the anchor, `tip` beside it. Undefined `text` has no tip. */
export function useTip(anchor: RefObject<HTMLElement | null>, text: string | undefined, fades = false) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>();
  const tip = useRef<HTMLSpanElement>(null);
  const id = useId();
  const shown = open && text != null;
  useLayoutEffect(() => {
    if (!shown) return;
    // Fixed to the viewport, so a scrolling or clipped ancestor cannot cut it off.
    const put = () => {
      const r = anchor.current!.getBoundingClientRect();
      const h = tip.current!.getBoundingClientRect().height;
      const below = r.bottom + 4, above = r.top - 4 - h, left = Math.max(8, Math.min(r.left, window.innerWidth - TIP_MAX - 8));
      if (below + h <= window.innerHeight - 8) setPlace({ top: below, left });
      // With no room above either it lies over its anchor, whose hover keeps it open: the pointer goes through.
      else setPlace(above < 0 ? { top: 0, left, pointerEvents: 'none' } : { top: above, left });
    };
    // Capture: Esc closes the tip wherever focus is, before a surrounding Dialog or Sheet sees the key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      setOpen(false);
    };
    put();
    window.addEventListener('scroll', put, true);
    window.addEventListener('resize', put);
    document.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('scroll', put, true);
      window.removeEventListener('resize', put);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, shown]);
  const el = text != null && (
    <span ref={tip} id={id} role="tooltip" data-theme="dark" className={styles.tip} style={place} hidden={!shown}>
      {text}
    </span>
  );
  return {
    // Tracked without a text too, so a reason that comes back finds the hover and focus as they are.
    hover: { onMouseEnter: () => setOpen(true), onMouseLeave: () => setOpen(false) },
    focus: { 'aria-describedby': text == null ? undefined : id, onFocus: () => setOpen(true), onBlur: () => setOpen(false) },
    // Open, it goes to <body>: a row's own stacking context would paint the rows after it over the tip.
    tip: !shown ? el : fades ? <OpenTip tip={tip}>{el}</OpenTip> : createPortal(el, document.body),
  };
}

export interface InfoTipProps {
  children: string;
  label?: string;
}

export function InfoTip({ children, label }: InfoTipProps) {
  const { t } = useTranslation('ui');
  const btn = useRef<HTMLButtonElement>(null);
  const { hover, focus, tip } = useTip(btn, children, true);
  return (
    <span className={styles.wrap} data-stub="InfoTip" {...hover}>
      <button ref={btn} type="button" className={styles.btn} aria-label={label ?? t('infoTip.label')} {...focus}>
        <span className={styles.ring} aria-hidden="true">
          i
        </span>
      </button>
      {tip}
    </span>
  );
}
