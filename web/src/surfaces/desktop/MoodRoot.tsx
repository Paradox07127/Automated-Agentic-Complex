import { useEffect, useRef, useState } from 'react';
import { MOOD_PANEL } from '../../../../protocol/ui-bridge/desktop.mts';
import { getBridge } from '../../bridge';
import { moodFrames } from '../../design/moodFrames.generated';
import { animate, fxCalm } from '../../ui/fx/motion';
import { useAnchor } from './hooks/useAnchor';
import { useDeskPage } from './hooks/useDeskPage';
import { useDesktopState } from './hooks/useDesktopState';
import { useMountedLog } from './hooks/useMountedLog';
import { useRegions } from './hooks/useRegions';
import { MoodLines, type MoodKey } from './tags/MoodMark';
import styles from './MoodRoot.module.css';

type Face = keyof typeof moodFrames;

/** The feed replays older events to a page that connects: a face this late is not shown. */
const FRESH_MS = 5000;
/** A face that is not held goes round its loop for about this long, once at least. */
const HOLD_MS = 2600;
/** Frames a second of a sheet's entry and exit, and of its loop. */
const EDGE_FPS = 60, LOOP_FPS = 30;
const COLUMNS = 10;
/** A sheet's frame in CSS px: a face with a tail, which has an entry of its own, and one without. */
const PIN = { w: 76, h: 80 }, CARD = { w: 100, h: 76 };

/** The lines drawn for each face without the game's art. */
const PLAIN: Record<Face, MoodKey> = {
  think: 'thinking', work: 'busy', happy: 'happy', sad: 'sad', surprised: 'surprised', sigh: 'low', upset: 'low', tired: 'sleepy',
  love: 'happy', good: 'happy', flustered: 'low', hello: 'happy', thanks: 'happy', sorry: 'sad', ok: 'normal', no: 'low',
  what: 'thinking', ponder: 'thinking', look: 'normal', grin: 'happy', dazzled: 'surprised', proud: 'happy', cheer: 'happy',
  sulky: 'sad', oops: 'surprised', cool: 'normal', bet: 'happy',
  hurry: 'surprised', stern: 'low',
};

const POPPED: Keyframe = { opacity: 0, transform: 'scale(0.7)' };

/** Plays `face` once through: in, round while `held` or for `HOLD_MS`, out. */
function MoodFace({ face, held, onEnd }: { face: Face; held: boolean; onEnd: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const loop = useRef<Animation | null>(null);
  const stays = useRef(held);
  const kit = document.documentElement.hasAttribute('data-kit');
  const [entry, round, exit] = moodFrames[face];
  const size = entry > 0 ? PIN : CARD;
  const sheet = `/game-ui/mood/${face}.webp`;
  const at = (i: number) => `${-(i % COLUMNS) * size.w}px ${-Math.floor(i / COLUMNS) * size.h}px`;

  useEffect(() => {
    stays.current = held;
    // Let go, it ends with the round it is on.
    const timing = loop.current?.effect?.getComputedTiming();
    if (!held && timing?.iterations === Infinity) loop.current!.effect!.updateTiming({ iterations: (timing.currentIteration ?? 0) + 1 });
  }, [held]);

  useEffect(() => {
    const el = ref.current!, calm = fxCalm();
    let live = true;
    const running = new Set<Animation>();
    const run = (frames: Keyframe[], options: KeyframeAnimationOptions) => {
      const a = animate(el, frames, { fill: 'forwards', ...options });
      if (a) running.add(a);
      return a;
    };
    const film = (from: number, count: number, fps: number, iterations = 1) => run(
      Array.from({ length: count + 1 }, (_, i) => ({ backgroundPosition: at(from + Math.min(i, count - 1)), offset: i / count, easing: 'steps(1, end)' })),
      { duration: (count / fps) * 1000, iterations });
    const play = async () => {
      if (kit) {
        const image = new Image();
        image.src = sheet;
        await image.decode();
        if (!live) return;
        el.style.backgroundImage = `url('${sheet}')`;
      }
      const moves = kit && !calm, pops = !calm && (!kit || entry === 0);
      if (pops) run([POPPED, {}], { duration: 200, easing: 'cubic-bezier(.333, 0, 0, 1)', fill: 'backwards' });
      if (moves && entry > 0) await film(0, entry, EDGE_FPS)?.finished;
      const seconds = moves ? round / LOOP_FPS : HOLD_MS / 1000;
      const rounds = stays.current ? Infinity : Math.max(1, Math.round(HOLD_MS / 1000 / seconds));
      loop.current = moves ? film(entry, round, LOOP_FPS, rounds) : run([{ opacity: 1 }, { opacity: 1 }], { duration: HOLD_MS, iterations: rounds });
      await loop.current?.finished;
      if (moves && exit > 0) await film(entry + round, exit, EDGE_FPS)?.finished;
      if (pops) await run([{}, POPPED], { duration: 150 })?.finished;
      if (live) onEnd();
    };
    // Cancelled as it leaves, or no picture: nothing is left to show.
    play().catch(() => live && onEnd());
    return () => {
      live = false;
      running.forEach((a) => a.cancel());
    };
  }, []);

  return (
    <div
      ref={ref}
      className={styles.face}
      data-region=""
      data-face={face}
      data-plain={kit ? undefined : ''}
      style={kit ? { width: size.w, height: size.h, backgroundSize: `${COLUMNS * size.w}px auto`, backgroundPosition: at(entry + Math.floor(round / 2)) } : undefined}
    >
      {!kit && <MoodLines mood={PLAIN[face]} size={40} />}
    </div>
  );
}

/** `stack.html#/mood`, the bubble on her head: the face agentd's feed `mood` events name. It takes no pointer. */
export function MoodRoot() {
  const still = useDeskPage();
  const docked = useAnchor((a) => a?.docked ?? null) !== null;
  const gone = useDesktopState((s) => s?.performing === true) || docked;
  const away = useRef(gone);
  const [shown, setShown] = useState<{ face: Face; held: boolean; id: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useRegions(rootRef);
  useMountedLog('mood');
  useEffect(() => getBridge().window.setContentSize(MOOD_PANEL), []);

  useEffect(() => {
    away.current = gone;
    if (gone) setShown(null);
  }, [gone]);

  useEffect(() => {
    let id = 0;
    const letGo = () => setShown((s) => s && { ...s, held: false });
    return getBridge().feed.subscribe((e) => {
      if (e.event === 'reset' || e.event === 'gap') return letGo();
      if (e.event !== 'mood') return;
      const { face, held, at } = JSON.parse(e.data) as { face: Face | null; held: boolean; at: number };
      if (face === null) return letGo();
      if (away.current || (!still && Date.now() - at * 1000 > FRESH_MS)) return;
      id += 1;
      // The face already up goes on instead of starting again.
      setShown((s) => (s?.face === face ? { ...s, held: s.held && held } : { face, held, id }));
    }, letGo);
  }, [still]);

  return (
    <div ref={rootRef} className={styles.root} data-surface-root="mood" data-theme="dark" style={MOOD_PANEL} aria-hidden="true">
      {shown && <MoodFace key={shown.id} face={shown.face} held={shown.held} onEnd={() => setShown((s) => (s?.id === shown.id ? null : s))} />}
    </div>
  );
}
