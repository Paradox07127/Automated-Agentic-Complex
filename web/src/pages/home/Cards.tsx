import { memo, useEffect, useState } from 'react';
import { getBridge } from '../../bridge';
import { fpsReadout } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { weekdayLabel } from '../../domain/schedules';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { Icon, type IconName } from '../../ui';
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

/** The time to the second and the date. A hidden page does not tick. */
function Clock({ base, still }: { base: number; still: boolean }) {
  const [live, setLive] = useState(base);
  useEffect(() => {
    if (still) return;
    // The app clock less Date.now().
    const skew = base - Date.now();
    let next: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      clearTimeout(next);
      if (document.hidden) return;
      const now = Date.now() + skew;
      setLive(now);
      next = setTimeout(tick, 1000 - (now % 1000));
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearTimeout(next);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [base, still]);
  const now = still ? base : live;
  return (
    <>
      <time className={`${styles.time} num`} dateTime={new Date(now).toISOString()}>
        {formatClock(now, { seconds: true })}
      </time>
      <span className={styles.date}>{dateText(now)}</span>
    </>
  );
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
