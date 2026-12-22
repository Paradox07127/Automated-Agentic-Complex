import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTipPlace } from './InfoTip';
import tipStyles from './InfoTip.module.css';

interface ReasonProps {
  'aria-describedby'?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
}

/**
 * 禁用原因提示（Btn、IconBtn 共用）：按键悬停或聚焦时用 ⓘ 同款深色浮层说明为什么点不了，Esc 收起。
 * `props` 写到按键上；`tip` 放在按键旁边。没有原因时 `tip` 是空的。
 */
export function useReasonTip(anchor: RefObject<HTMLElement | null>, why: string | undefined): { props: ReasonProps; tip: ReactNode } {
  const [open, setOpen] = useState(false);
  const tipEl = useRef<HTMLSpanElement>(null);
  const id = useId();
  const shown = open && why != null;
  const place = useTipPlace(anchor, tipEl, shown);
  useLayoutEffect(() => {
    if (!shown) return;
    // Capture, as InfoTip does: the first Esc closes the reason wherever focus is, before a surrounding Dialog or Sheet sees it.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [shown]);
  // Hover and focus are tracked while the key is usable too, so a reason that comes back finds them as they are.
  const track = { onMouseEnter: () => setOpen(true), onMouseLeave: () => setOpen(false), onFocus: () => setOpen(true), onBlur: () => setOpen(false) };
  if (why == null) return { props: track, tip: null };
  const el = (
    <span ref={tipEl} id={id} role="tooltip" data-theme="dark" className={tipStyles.tip} style={place} hidden={!shown}>
      {why}
    </span>
  );
  return {
    props: { 'aria-describedby': id, ...track },
    // Open, in <body> like InfoTip's tip, out of any row's stacking context.
    tip: shown ? createPortal(el, document.body) : el,
  };
}
