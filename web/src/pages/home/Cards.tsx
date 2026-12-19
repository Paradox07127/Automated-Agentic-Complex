import type { CSSProperties } from 'react';
import { getBridge } from '../../bridge';
import { formatClock, fpsReadout } from '../../domain';
import { weekdayLabel } from '../../domain/schedules';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { Icon, type IconName } from '../../ui';
import { CharMeta, WatchDeco } from '../../ui/game';
import { Slab, type Pt } from '../../ui/game/Slab';
import { useRenderStats } from '../diag/useDiag';
import { useNow } from '../overview/nav';
import { BAR, BAR_SLOTS, type Box, type KeyShape } from './geometry';
import styles from './Cards.module.css';

const at = (b: Box): CSSProperties => ({ left: b.left, top: b.top, width: b.width, height: b.height });

export interface BarAction {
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

/** Top_RightNode: the time to the second and the date on a pill forward of the face, as the game's wallet bar.
 *  It ticks each second on its own, so the page around it does not draw again. */
export function Counters({ box, now: base, still }: { box: Box; now: number; still: boolean }) {
  const now = useNow(base, still, 1000);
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
          <time className={`${styles.time} num`} dateTime={new Date(now).toISOString()}>
            {formatClock(now, { seconds: true })}
          </time>
          <span className={styles.date}>{dateText(now)}</span>
        </span>
      </Slab>
    </div>
  );
}
