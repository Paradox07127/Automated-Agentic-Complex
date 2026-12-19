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

/** ⓘ 说明：15 px 细圈里一个粗体 i，悬停或聚焦时显示说明，Esc 关闭；承接从页面上移走的说明句。说明框是深色提示面板。 */
export interface InfoTipProps {
  /** 说明文字，1–2 句 */
  children: string;
  /** ⓘ 的读屏名称，默认「说明」 */
  label?: string;
  /** 初始就显示（截图用） */
  defaultOpen?: boolean;
}

const TIP_MAX = 275;

/** Where an open tip goes: fixed to the viewport so a scrolling or clipped ancestor cannot cut it off; flips above the anchor when there is no room below. */
export function useTipPlace(anchor: RefObject<HTMLElement | null>, tip: RefObject<HTMLElement | null>, open: boolean): CSSProperties | undefined {
  const [place, setPlace] = useState<CSSProperties>();
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const h = tip.current?.getBoundingClientRect().height ?? 0;
      const below = r.bottom + 4;
      setPlace({ top: below + h > window.innerHeight - 8 ? r.top - 4 - h : below, left: Math.max(8, Math.min(r.left, window.innerWidth - TIP_MAX - 8)) });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor, tip, open]);
  return place;
}

export function InfoTip({ children, label, defaultOpen = false }: InfoTipProps) {
  const { t } = useTranslation('ui');
  const [open, setOpen] = useState(defaultOpen);
  const btn = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const place = useTipPlace(btn, tip, open);
  useLayoutEffect(() => {
    if (!open) return;
    // Capture so the hover-opened tip closes on Esc wherever focus is, before a surrounding Dialog or Sheet sees the key.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);
  const tipEl = (
    <span ref={tip} id={tipId} role="tooltip" data-theme="dark" className={styles.tip} style={place} hidden={!open}>
      {children}
    </span>
  );
  return (
    <span className={styles.wrap} data-stub="InfoTip" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        ref={btn}
        type="button"
        className={styles.btn}
        aria-label={label ?? t('infoTip.label')}
        aria-describedby={tipId}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        {/* The ring holds the i itself (.g-info): no plate of its own between them. */}
        <span className={styles.ring} aria-hidden="true">
          i
        </span>
      </button>
      {/* The tips panel is dark in both themes, so its text reads dark-theme tokens. Open, it goes to <body>: a row's own stacking
          context would otherwise paint the rows after it over the tip. */}
      {open ? <OpenTip tip={tip}>{tipEl}</OpenTip> : tipEl}
    </span>
  );
}
