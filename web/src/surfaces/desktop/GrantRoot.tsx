import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { GrantGuideState } from '../../bridge/grant';
import { CloseAct } from './bubble/Acts';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import styles from './GrantRoot.module.css';

/** The card's distance under System Settings' window, and its inset over the window's bottom when the screen has no room under it. */
const GAP = 12;
const INSET = 20;
const EDGE = 8;
/** The flights in and back; main waits LEAVE_MS (src/main/grant/guide.ts) before it closes the page. */
const ENTER_MS = 640;
const LEAVE_MS = 520;
/** How long the icon's slot stays empty after a drag starts: the page hears no end of the system's drag. */
const LIFTED_MS = 4000;

type Box = { left: number; top: number; w: number; h: number };

/** Centred under the window; over its bottom edge when the screen ends first; inside the page. */
function cardPlace(a: GrantGuideState['anchor'], w: number, h: number): { left: number; top: number } {
  let top = a.y + a.height + GAP;
  if (top + h > window.innerHeight - EDGE) top = a.y + a.height - h - INSET;
  return {
    left: Math.min(Math.max(a.x + a.width / 2 - w / 2, EDGE), window.innerWidth - w - EDGE),
    top: Math.min(Math.max(top, EDGE), window.innerHeight - h - EDGE),
  };
}

/** The card's way from the button's centre to its place (or back), arcing up as a thrown card does. */
function flight(card: Box, from: NonNullable<GrantGuideState['from']>): Keyframe[] {
  const dx = from.x + from.width / 2 - (card.left + card.w / 2), dy = from.y + from.height / 2 - (card.top + card.h / 2);
  const arc = Math.min(160, Math.hypot(dx, dy) * 0.22);
  return [
    { transform: `translate(${dx}px, ${dy}px) scale(.3)`, opacity: 0 },
    { offset: 0.18, opacity: 1 },
    { offset: 0.55, transform: `translate(${dx * 0.32}px, ${dy * 0.32 - arc}px) scale(.88)` },
    { offset: 0.84, transform: 'translate(0, 0) scale(1.025)' },
    { transform: 'translate(0, 0) scale(1)', opacity: 1 },
  ];
}

/** `stack.html#/grant`: 拖进系统设置. One card under System Settings' window: the app's icon to drag into the privacy list above,
 *  or, where the list takes no drop, the app to choose under its +, then the success mark once the grant reads granted. Native covers the window's screen with the page; only the card takes
 *  the pointer. */
export function GrantRoot() {
  const { t } = useTranslation(['surfaces', 'settings', 'common']);
  const root = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const [state, setState] = useState<GrantGuideState | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [lifted, setLifted] = useState(false);
  const [dragError, setDragError] = useState(false);
  const flown = useRef<'none' | 'in' | 'back'>('none');

  useEffect(() => getBridge().grant.onState((s) => {
    setState(s);
    if (s.phase !== 'wait') setDragError(false);
  }), []);
  useRegions(root);
  useLayoutEffect(() => {
    const el = card.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  const place = state && size.w > 0 ? cardPlace(state.anchor, size.w, size.h) : null;

  // In once the card has its size, back when the guide leaves.
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !state || !place) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const box = { ...place, w: size.w, h: size.h };
    if (state.phase !== 'leave' && flown.current === 'none') {
      flown.current = 'in';
      if (still || !state.from) el.animate([{ opacity: 0, transform: still ? 'none' : 'scale(.92)' }, { opacity: 1, transform: 'none' }], { duration: still ? 160 : 260, easing: 'ease-out' });
      else el.animate(flight(box, state.from), { duration: ENTER_MS, easing: 'cubic-bezier(.25,.8,.3,1)' });
    } else if (state.phase === 'leave' && flown.current !== 'back') {
      flown.current = 'back';
      const back = still || !state.from ? [{ opacity: 1 }, { opacity: 0, transform: still ? 'none' : 'scale(.92)' }] : flight(box, state.from).reverse()
        .map((k) => (k.offset === undefined ? k : { ...k, offset: 1 - (k.offset as number) }));
      el.animate(back, { duration: still ? 160 : LEAVE_MS, easing: 'cubic-bezier(.55,0,.7,.4)', fill: 'forwards' });
    } else if (state.phase === 'wait' && flown.current === 'back') {
      // The fake bridge's demo starts over.
      flown.current = 'none';
    }
  }, [state, place, size]);

  useEffect(() => {
    if (!lifted) return;
    const back = setTimeout(() => setLifted(false), LIFTED_MS);
    return () => clearTimeout(back);
  }, [lifted]);

  if (!state) return <div ref={root} className={styles.root} />;
  const granted = state.phase !== 'wait', drop = state.drop;
  const name = t(`settings:perms.${state.kind}.label`);
  return (
    <div ref={root} className={styles.root} data-theme="dark">
      <section
        ref={card}
        className={`${panel.panel} ${styles.card}`}
        data-region={state.shown && state.phase === 'wait' ? '' : undefined}
        data-hidden={state.shown ? undefined : ''}
        data-granted={granted ? '' : undefined}
        data-add={drop ? undefined : ''}
        style={place ?? { visibility: 'hidden' }}
        aria-live="polite"
      >
        <div
          className={styles.slot}
          data-lifted={lifted ? '' : undefined}
          onPointerEnter={() => setLifted(false)}
        >
          {drop && (
            <i className={styles.hint} aria-hidden>
              <svg viewBox="0 0 16 10"><path d="M2 8.5 8 2.5l6 6" /></svg>
              <svg viewBox="0 0 16 10"><path d="M2 8.5 8 2.5l6 6" /></svg>
            </i>
          )}
          <img
            className={styles.icon}
            src={state.icon}
            alt={drop ? t('grant.dragLabel', { app: state.app }) : state.app}
            draggable={drop && !granted}
            onDragStart={(e) => {
              e.preventDefault();
              setDragError(false);
              setLifted(true);
              void getBridge().grant.drag().catch(() => {
                setLifted(false);
                setDragError(true);
              });
            }}
          />
          <i className={styles.ring} aria-hidden />
          <i className={styles.check} aria-hidden>
            <svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg>
          </i>
        </div>
        <div className={styles.words}>
          <b>{granted ? t('grant.granted', { name }) : t(drop ? 'grant.drag' : 'grant.add', { app: state.app })}</b>
          {!granted && drop && <span>{t('grant.listed')}</span>}
          {!granted && dragError && <span className={panel.err} role="alert">{t('grant.dragFailed')}</span>}
        </div>
        {!granted && (
          <div className={styles.close}>
            <CloseAct onClose={() => void getBridge().grant.close().catch(() => {})} />
          </div>
        )}
      </section>
    </div>
  );
}
