import { memo, useEffect, useState } from 'react';
import { appNow } from '../../bridge/clock';
import { fpsReadout } from '../../domain';
import { MINUTE } from '../../domain/units';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { weekdayLabel } from '../../domain/timed';
import i18next from '../../i18n';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { Icon, useUncovered, type IconName } from '../../ui';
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

/** The bottom bar: its glow and two yellow slots cut from the ring, the left one (icon first)
 *  and the right one (icon last). With one slot the glow lies under it alone. */
export function BottomBar({ left, right }: { left: BarAction; right: BarAction | undefined }) {
  const slot = (k: KeyShape, a: BarAction, end: boolean) => (
    <button type="button" className={styles.slot} style={at(k.box)} aria-description={a.dormant} title={a.dormant} data-dormant={a.dormant ? '' : undefined} onClick={a.onClick}>
      <Slab pts={k.pts} w={k.box.width} h={k.box.height} depth={8} tone="yellow" skin={end ? 'slotR' : 'slotL'}>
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
  const dev = useDevMode();
  const uncovered = useUncovered();
  const fps = useRenderStats(dev && uncovered, (samples) => fpsReadout(samples.at(-1)?.fps)).at(-1)?.fps;
  return <CharMeta outfit={outfit} fps={dev ? fpsReadout(fps) : undefined} />;
}

const dateText = (t: number) => {
  const d = new Date(t);
  return i18next.t('home:cards.date', { month: d.getMonth() + 1, day: d.getDate(), weekday: weekdayLabel(d.getDay() || 7) });
};

/** The time to the second and the date. A hidden page does not tick; one beside the window in use, or under a dialog, ticks once a minute. */
function Clock() {
  const { still } = useDemo();
  const uncovered = useUncovered();
  // 0 under the shell; the fake bridge's clock goes on from its pinned time.
  const [skew] = useState(() => appNow() - Date.now());
  const [now, setNow] = useState(appNow);
  useEffect(() => {
    if (still) return;
    let next: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      clearTimeout(next);
      if (document.hidden) return;
      const now = Date.now() + skew;
      setNow(now);
      const step = uncovered ? 1000 : MINUTE;
      next = setTimeout(tick, step - (now % step));
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearTimeout(next);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [still, uncovered, skew]);
  return (
    <>
      <time className={`${styles.time} num`} dateTime={new Date(now).toISOString()} aria-label={formatClock(now, { seconds: true })}>
        {/* All sixty seconds of the minute, moved and not written anew: a repaint each second keeps the GPU process from ever freeing its paint buffers. */}
        <span className={styles.minute} style={{ transform: `translate3d(0, ${-new Date(now).getSeconds()}em, 0)` }} aria-hidden="true">
          {Array.from({ length: 60 }, (_, s) => `${formatClock(now)}:${pad2(s)}`).join('\n')}
        </span>
      </time>
      <span className={styles.date}>{dateText(now)}</span>
    </>
  );
}

/** The time to the second and the date on a pill forward of the face, as the game's wallet bar. */
export const Counters = memo(function Counters({ box }: { box: Box }) {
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
          <Clock />
        </span>
      </Slab>
    </div>
  );
});
