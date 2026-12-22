import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { GameClip } from '../../design/gameClips.generated';
import { animate, fxCalm } from './motion';

interface GameClipOptions {
  /** Play forward once mounted (entrances). */
  autoplay?: boolean;
}

interface GameClipControls {
  /** Forward from where the clip stands; resolves when it ends. */
  play(): Promise<void>;
  /** Backward to the first frame (hover out). */
  reverse(): Promise<void>;
  /** To the first frame at once (a pressed key, which the game snaps back to Normal). */
  rest(): void;
  /** Holds the clip where it stands; play() goes on from there. */
  pause(): void;
  /** Writes where the clip ended into each node's own style and drops its animations. */
  settle(): void;
  /** The current run. */
  readonly finished: Promise<void>;
}

/** The `[data-g="<key>"]` elements under root, root included. */
export function targets(root: Element, key: string): Element[] {
  const sel = `[data-g="${key}"]`;
  return [...(root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
}

/** The clip with only the tracks of these `data-g` keys. */
export function pickTracks(clip: GameClip, keys: readonly string[]): GameClip {
  return { ...clip, tracks: clip.tracks.filter((t) => keys.includes(t.key)) };
}

// delayClip's result → the clip it delays.
const delayed = new WeakMap<GameClip, GameClip>();
const undelayed = (clip: GameClip) => delayed.get(clip) ?? clip;

/**
 * The clip held on its first frame for `ms` before it runs (a staggered list); the same clip for 0. Memoize it: a new clip replays,
 * except an entrance that already ran to its end and now only has another delay (its row moved), which stays at its end frame.
 */
export function delayClip(clip: GameClip, ms: number): GameClip {
  if (ms <= 0) return clip;
  const total = clip.duration + ms;
  const at = (offset: number) => (ms + offset * clip.duration) / total;
  const out = {
    ...clip,
    duration: total,
    tracks: clip.tracks.map((t) => ({ ...t, keyframes: [{ ...t.keyframes[0]!, offset: 0, easing: 'linear' }, ...t.keyframes.map((k) => ({ ...k, offset: at(k.offset) }))] })),
  };
  delayed.set(out, clip);
  return out;
}

/** A track's keyframes as Web Animations keyframes. */
export function keyframes(track: GameClip['tracks'][number]): Keyframe[] {
  return track.keyframes.map((k) => ({ offset: k.offset, easing: k.easing, [track.property]: k.value }));
}

/**
 * Plays a game clip (gameClips.generated.ts) with Web Animations on the `[data-g="<key>"]` elements under root.
 * Still shots and reduced motion jump to the end frame (loops stay at rest); a loop pauses while the document is hidden,
 * and an autoplayed entry clip waits for a hidden document to show.
 */
export function useGameClip(clip: GameClip, rootRef: RefObject<Element | null>, opts: GameClipOptions = {}): GameClipControls {
  const anims = useRef<Animation[]>([]);
  const done = useRef<Promise<void>>(Promise.resolve());
  // The caller paused or rested it: showing the document again must not resume it.
  const held = useRef(false);
  // The undelayed clip whose autoplayed entrance last ran to its end.
  const entered = useRef<GameClip | null>(null);

  const controls = useMemo(() => {
    const run = (rate: 1 | -1): Promise<void> => {
      held.current = false;
      const root = rootRef.current;
      if (!root) return done.current;
      const calm = fxCalm();
      if (clip.loop && calm) return done.current;
      if (anims.current.length === 0) {
        const timing: KeyframeAnimationOptions = { duration: clip.duration, iterations: clip.loop ? Infinity : 1, fill: clip.loop ? 'none' : 'both' };
        anims.current = clip.tracks.flatMap((t) => targets(root, t.key).flatMap((el) => animate(el, keyframes(t), timing) ?? []));
        if (rate < 0) for (const a of anims.current) a.currentTime = clip.duration;
      }
      for (const a of anims.current) {
        a.playbackRate = rate;
        a.play();
        if (calm) a.finish();
        else if (clip.loop && document.hidden) a.pause();
      }
      done.current = Promise.all(anims.current.map((a) => a.finished.catch(() => a))).then(() => undefined);
      return done.current;
    };
    return {
      play: () => run(1),
      reverse: () => run(-1),
      rest: () => {
        held.current = true;
        for (const a of anims.current) {
          a.pause();
          a.currentTime = 0;
        }
      },
      pause: () => {
        held.current = true;
        for (const a of anims.current) a.pause();
      },
      settle: () => {
        for (const a of anims.current) {
          a.commitStyles();
          a.cancel();
        }
        anims.current = [];
      },
      get finished() {
        return done.current;
      },
    } satisfies GameClipControls;
  }, [clip, rootRef]);

  useEffect(() => {
    // The shell loads the main window before its first open: an entry clip that ran in the hidden document would be over
    // before anyone saw it, so it holds its first frame until the document shows.
    const again = opts.autoplay && !clip.loop && entered.current === undelayed(clip);
    const wait = opts.autoplay && !clip.loop && !again && document.hidden && !fxCalm();
    if (opts.autoplay) void controls.play();
    if (again) for (const a of anims.current) a.finish();
    const shown = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', shown);
      // The app's Reduce Motion reaches a hidden window by IPC, possibly after mount.
      if (fxCalm()) {
        for (const a of anims.current) a.finish();
        return;
      }
      if (!held.current) for (const a of anims.current) if (a.playState === 'paused') a.play();
    };
    if (wait) {
      for (const a of anims.current) a.pause();
      document.addEventListener('visibilitychange', shown);
    }
    return () => {
      document.removeEventListener('visibilitychange', shown);
      entered.current = opts.autoplay && anims.current.length > 0 && anims.current.every((a) => a.playState === 'finished') ? undelayed(clip) : null;
      for (const a of anims.current) a.cancel();
      anims.current = [];
    };
  }, [controls, clip, opts.autoplay]);

  useEffect(() => {
    if (!clip.loop) return;
    const sync = () => {
      // Reduce Motion turned on while the loop exists drops it to rest; play() starts it again once motion is back.
      if (fxCalm()) {
        for (const a of anims.current) a.cancel();
        anims.current = [];
        return;
      }
      for (const a of anims.current) {
        if (document.hidden) a.pause();
        else if (!held.current && a.playState === 'paused') a.play();
      }
    };
    document.addEventListener('visibilitychange', sync);
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    media?.addEventListener('change', sync);
    const app = new MutationObserver(sync);
    app.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduce-motion'] });
    return () => {
      document.removeEventListener('visibilitychange', sync);
      media?.removeEventListener('change', sync);
      app.disconnect();
    };
  }, [clip.loop]);

  return controls;
}
