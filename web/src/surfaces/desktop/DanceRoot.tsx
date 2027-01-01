import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ActionProgress } from '../../bridge';
import type { DanceBarState } from '../../bridge/overlays';
import { DanceLyrics } from '../../features/character/DanceLyrics';
import { Transport, useActionTransport } from '../../features/character/Transport';
import { Volume } from '../../features/character/Volume';
import { callOffPlay } from '../../features/character/useDances';
import { useBrief } from '../../ui/useBrief';
import { IconBtn } from '../../ui';
import { DancePanel } from './DancePanel';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import { reasonText } from './reason';
import styles from './DanceRoot.module.css';

/** A dance's strip shows this long when it begins, after its count. */
const FRESH_MS = 3000;
/** The strip with the room under it, and with the lists over it where the screen has the height, in CSS px. */
const STRIP = { width: 510, height: 68 };
const LISTS = { width: 510, height: 640 };

/** `stack.html#/dance`: the player of the dance on the desktop, in one bar at the foot of her screen, and over the bar's place its
 *  lyrics or, once opened, the user's lists.
 *  Native keeps the window while she dances; the bar comes up when a dance begins, with the
 *  pointer on its place or on her, and while she is paused, the lists are open or the user has hold of it. */
export function DanceRoot() {
  const { t } = useTranslation('surfaces');
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<DanceBarState | null>(null);
  const [note, tell] = useBrief<string>(4000);
  const [fresh, setFresh] = useState(true);
  // The pointer is down on the bar, and its slider is open.
  const [held, setHeld] = useState(false);
  const [level, setLevel] = useState(false);
  const { progress, seeking, control } = useActionTransport((text) => tell(typeof text === 'string' ? text : null));
  const { avatar, dance, dances, window: shell } = getBridge();
  useEffect(() => dance.onState(setState), []);
  useRegions(ref);
  const id = state?.id, startsAt = state?.startsAt ?? null, counting = startsAt !== null;
  useEffect(() => {
    setFresh(!counting);
    if (counting) return;
    const timer = setTimeout(() => setFresh(false), FRESH_MS);
    return () => clearTimeout(timer);
  }, [id, counting]);
  useEffect(() => {
    if (!held) return;
    // Let go outside the window, it is told by the pointer that comes back without a button.
    const drop = (e: PointerEvent) => (e.type !== 'pointermove' || e.buttons === 0) && setHeld(false);
    const ends = ['pointerup', 'pointercancel', 'pointermove'] as const;
    ends.forEach((type) => window.addEventListener(type, drop));
    return () => ends.forEach((type) => window.removeEventListener(type, drop));
  }, [held]);
  const open = state?.open === true;
  // The shell makes the room, answers with `open`, and closes them at a press elsewhere.
  const setOpen = (on: boolean) => shell.setContentSize(on ? LISTS : STRIP);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && setOpen(false);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);
  const run = (act: Promise<unknown>) => void act.catch((e: unknown) => tell(t('dance.failed', { reason: reasonText(e) })));
  const mine = progress?.id === id ? progress : null;
  // Between two dances of a list the last one's bar stays. Another motion has none: the keys would act on it.
  const last = useRef<ActionProgress | null>(null);
  if (mine !== null) last.current = mine;
  const shown = mine ?? (progress === null || progress.id.startsWith('mmd_') ? last.current : null);
  const at = useMemo(() => mine && { t: mine.tS, paused: mine.paused }, [mine]);
  const on = state !== null && shown !== null && (state.near || fresh || held || level || open || shown.paused || note !== null);
  return (
    <div ref={ref} className={panel.cover} data-theme="dark">
      {state?.lyrics && (
        <div className={styles.words} data-behind={open || undefined}>
          <DanceLyrics key={id} className={styles.lyrics} words={state.lyrics} offsetS={state.lyrics.offsetS + (progress?.shiftS ?? 0)} rate={progress?.rate ?? 1} at={at} />
        </div>
      )}
      {startsAt !== null && <CountIn key={startsAt} to={startsAt} />}
      {open && state.bar && shown && <DancePanel now={state.id} paused={shown.paused} />}
      {state?.bar && shown && (
        <section className={styles.bar} data-region={on || undefined} data-on={on || undefined} onPointerDown={() => setHeld(true)} aria-label={t('dance.title')}>
          <b className={styles.name} title={state.title}>
            {note ?? state.title}
          </b>
          <div className={styles.keys}>
            <Transport
              progress={shown}
              seeking={seeking}
              onControl={control}
              previous={(state.previous || state.next) && <IconBtn icon="prev" label={t('dance.previous')} disabled={!state.previous} disabledReason={t('dance.noPrevious')} onClick={() => run(dances.skip(-1))} />}
              next={(state.previous || state.next) && <IconBtn icon="next" label={t('dance.next')} disabled={!state.next} disabledReason={t('dance.noNext')} onClick={() => run(dances.skip(1))} />}
            />
            <Volume value={state.volume} onOpen={setLevel} onChange={(v) => dance.setVolume(v).catch((e: unknown) => tell(t('dance.failed', { reason: reasonText(e) })))} />
            <IconBtn icon="stop" label={t('dance.stop')} onClick={() => { callOffPlay(); run(avatar.stopAction()); }} />
            <IconBtn icon={open ? 'fold' : 'expand'} label={t(open ? 'dance.close' : 'dance.open')} expanded={open} onClick={() => setOpen(!open)} />
          </div>
        </section>
      )}
    </div>
  );
}

/** The seconds until she begins, one after the other over the strip's place. */
function CountIn({ to }: { to: number }) {
  const secondsLeft = () => Math.ceil((to - Date.now()) / 1000);
  const [left, setLeft] = useState(secondsLeft);
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setLeft(Math.min(left - 1, secondsLeft())), Math.max(20, to - Date.now() - (left - 1) * 1000));
    return () => clearTimeout(timer);
  }, [left]);
  return left > 0 && <b key={left} className={styles.count} role="timer">{left}</b>;
}
