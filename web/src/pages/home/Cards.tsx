import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getBridge } from '../../bridge';
import { fpsReadout } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { weekdayLabel } from '../../domain/schedules';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { LIFELONG } from '../../shell/prefetch';
import { Icon, type IconName } from '../../ui';
import { animate } from '../../ui/fx/motion';
import { CharMeta, WatchDeco } from '../../ui/game';
import { Slab, type Pt } from '../../ui/game/Slab';
import { useRenderStats } from '../diag/useDiag';
import { at, BAR, BAR_SLOTS, type Box, type KeyShape } from './geometry';
import styles from './Cards.module.css';

interface BarAction {
  icon: IconName;
  title: string;
  /** Its plug-in is off: a padlock in the icon's place, as on a locked watch key; the text says so on hover and to screen readers. */
  dormant?: string | undefined;
  onClick: () => void;
}

/** The bottom bar (HudBgShdow): its glow and two yellow slots cut from the ring, the game's TechtreeNode (icon first)
 *  and ReportNode (icon last). With one slot the glow lies under it alone. */
export function BottomBar({ left, right }: { left: BarAction; right: BarAction | undefined }) {
  const slot = (k: KeyShape, a: BarAction, end: boolean) => (
    <button type="button" className={styles.slot} style={at(k.box)} aria-description={a.dormant} title={a.dormant} data-dormant={a.dormant ? '' : undefined} onClick={a.onClick}>
      <Slab pts={k.pts} w={k.box.width} h={k.box.height} depth={8} tone="yellow" band={0.64} skin={end ? 'slotR' : 'slotL'}>
        <span className={styles.actIn} style={{ left: k.mid[0], top: k.mid[1] }} data-end={end || undefined}>
          {!end && <Icon name={a.dormant ? 'lock' : a.icon} size={16} />}
          <span className={styles.actName}>{a.title}</span>
          {end && <Icon name={a.dormant ? 'lock' : a.icon} size={16} />}
        </span>
        <i className={styles.mark} data-end={end || undefined} aria-hidden="true" />
      </Slab>
    </button>
  );
  return (
    <div className={styles.barNode} data-g="hudBar">
      <WatchDeco part="barGlow" className={styles.band} style={at(right ? BAR : BAR_SLOTS[0].box)} aria-hidden="true" />
      {slot(BAR_SLOTS[0], left, false)}
      {right && slot(BAR_SLOTS[1], right, true)}
    </div>
  );
}

/** Her outfit, and in 开发者模式 the renderer's frame rate; on its own so the once-a-second samples redraw only this line. */
export function LiveCharMeta({ outfit }: { outfit: string | null }) {
  const canAvatar = getBridge().capabilities.avatar;
  const dev = useDevMode();
  const fps = useRenderStats(canAvatar && dev).at(-1)?.fps;
  if (!canAvatar) return null;
  return <CharMeta outfit={outfit} fps={dev ? fpsReadout(fps) : undefined} />;
}

const dateText = (t: number) => {
  const d = new Date(t);
  return i18next.t('home:cards.date', { month: d.getMonth() + 1, day: d.getDate(), weekday: weekdayLabel(d.getDay() || 7) });
};

/** A row of the live clock, in px: the time's line, 18 px at line-height 1. */
const ROW = 18;
/** The strip steps through a minute's 60 seconds and holds on the next minute's first until its rows are written again. */
const TURN: Keyframe[] = [{ transform: 'translateY(0)' }, { transform: `translateY(${-60 * ROW}px)` }];

/** The time and the date. Live, they stand on a strip with a row for each second of the minute, laid out as the still
 *  ones are, that an animation the compositor runs steps on: the seconds tick without a script or a redraw of the page. */
function Clock({ base, still }: { base: number; still: boolean }) {
  const strip = useRef<HTMLSpanElement>(null);
  const turn = useRef<Animation | null>(null);
  // The app clock less Date.now().
  const skew = useRef(0);
  // The app clock when last set; its minute's rows are drawn.
  const [stamp, setStamp] = useState(base);
  const minute = stamp - (stamp % 60_000);
  useLayoutEffect(() => {
    if (still || !strip.current) return;
    const a = animate(strip.current, TURN, { id: LIFELONG, duration: 60_000, easing: 'steps(60)', fill: 'forwards' });
    turn.current = a;
    return () => {
      a?.cancel();
      turn.current = null;
    };
  }, [still]);
  useLayoutEffect(() => {
    if (still) return;
    skew.current = base - Date.now();
    let next: ReturnType<typeof setTimeout> | undefined;
    // Set again each minute and when the window shows again, as a sleep or a clock change moves the wall clock alone.
    const sync = () => {
      clearTimeout(next);
      if (document.hidden) return;
      const now = Date.now() + skew.current;
      // Kept while the strip shows this minute within half a second, so a reread of the same time redraws nothing.
      setStamp((was) => {
        const m = was - (was % 60_000);
        const at = turn.current?.currentTime;
        return now >= m && now - m < 60_000 && at != null && Math.abs(Number(at) - (now - m)) <= 500 ? was : now;
      });
      next = setTimeout(sync, 60_000 - (now % 60_000));
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearTimeout(next);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [base, still]);
  // Once the minute's rows are in.
  useLayoutEffect(() => {
    if (turn.current) turn.current.currentTime = Date.now() + skew.current - minute;
  }, [stamp, minute]);
  const lang = i18next.language;
  const live = useMemo(
    () =>
      still ? null : (
        <>
          <time className={styles.sr} dateTime={new Date(minute).toISOString()}>
            {formatClock(minute)}
          </time>
          <span className={styles.sr}>{dateText(minute)}</span>
          <span className={styles.ticker} style={{ height: ROW }} aria-hidden="true">
            <span ref={strip} className={styles.strip}>
              {Array.from({ length: 61 }, (_, i) => (
                <span key={i} className={styles.row} style={{ height: ROW }}>
                  <span className={`${styles.time} num`}>{formatClock(minute + i * 1000, { seconds: true })}</span>
                  <span className={styles.date}>{dateText(minute + i * 1000)}</span>
                </span>
              ))}
            </span>
          </span>
        </>
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dateText reads the language
    [still, minute, lang],
  );
  if (still)
    return (
      <>
        <time className={`${styles.time} num`} dateTime={new Date(base).toISOString()}>
          {formatClock(base, { seconds: true })}
        </time>
        <span className={styles.date}>{dateText(base)}</span>
      </>
    );
  return live;
}

/** Top_RightNode: the time to the second and the date on a pill forward of the face, as the game's wallet bar. */
export const Counters = memo(function Counters({ box, now: base, still }: { box: Box; now: number; still: boolean }) {
  const r = box.height / 2;
  const end = (cx: number, from: number): Pt[] =>
    Array.from({ length: 9 }, (_, i) => {
      const a = from + (i / 8) * Math.PI;
      return [cx + r * Math.cos(a), r + r * Math.sin(a)];
    });
  const pill = [...end(box.width - r, -Math.PI / 2), ...end(r, Math.PI / 2)];
  return (
    <div className={styles.counters} style={at(box)} role="group" aria-label={i18next.t('home:cards.clock')} data-g="wallet">
      <Slab pts={pill} w={box.width} h={box.height} depth={5} tone="dark" skin="wallet">
        <span className={styles.countersIn}>
          <span className={styles.focus} aria-hidden="true" />
          <Clock base={base} still={still} />
        </span>
      </Slab>
    </div>
  );
});
