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
  readonly finished: Promise<void>;
}

/** The `[data-g="<key>"]` elements under root, root included. */
export function targets(root: Element, key: string): Element[] {
  const sel = `[data-g="${key}"]`;
  return [...(root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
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

export function keyframes(track: GameClip['tracks'][number]): Keyframe[] {
  // Every layer of the home face lies under `watch`: moved by the compositor, Chromium draws them all anew at the scale of the move,
  // and again when it ends. `add`, on a node that has no translate of its own, is the same move made by the page.
  const composite = track.key === 'watch' ? 'add' : 'auto';
  return track.keyframes.map((k) => ({ offset: k.offset, easing: k.easing, composite, [track.property]: k.value }));
}

/**
 * Plays a game clip (gameClips.generated.ts) with Web Animations on the `[data-g="<key>"]` elements under root.
 * Still shots and reduced motion jump to the end frame (loops stay at rest); a loop pauses while the document is hidden,
 * and an autoplayed entry clip waits for a hidden document to show.
 */
export function useGameClip(clip: GameClip, rootRef: RefObject<Element | null>, opts: GameClipOptions = {}): GameClipControls {
  const anims = useRef<Animation[]>([]);
  const done = useRef<Promise<void>>(Promise.resolve());
  // Only a requested play can resume when the document becomes visible or motion returns.
  const held = useRef(true);
  // The undelayed clip whose autoplayed entrance last ran to its end.
  const entered = useRef<GameClip | null>(null);

  const controls = useMemo(() => {
    const run = (rate: 1 | -1): Promise<void> => {
      const root = rootRef.current;
      if (!root) return done.current;
      held.current = false;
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
      // A loop's `finished` never settles.
      if (!clip.loop) done.current = Promise.all(anims.current.map((a) => a.finished.catch(() => a))).then(() => undefined);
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
      get finished() {
        return done.current;
      },
    } satisfies GameClipControls;
  }, [clip, rootRef]);

  useEffect(() => {
    // The closed main window goes to its next page while hidden: an entry clip that ran then would be over before anyone
    // saw it, so it holds its first frame until the document shows.
    const again = opts.autoplay && !clip.loop && entered.current === undelayed(clip);
    const wait = opts.autoplay && !clip.loop && !again && document.hidden && !fxCalm();
    if (opts.autoplay) void controls.play();
    if (again) for (const a of anims.current) a.finish();
    // At its end an entrance writes its last frame into each node's own style and drops its animations. Left on, it would hold the
    // nodes' opacity, and Chromium flattens the 3D under a held opacity (home's raised keys would drop onto their plates) and draws
    // the node off screen again on every frame in which something inside it moves.
    let ended = false;
    let live = true;
    if (opts.autoplay && !clip.loop && anims.current.length)
      void controls.finished.then(() => {
        if (!live) return;
        ended = true;
        held.current = true;
        for (const a of anims.current) {
          // commitStyles throws on a node that is not drawn: a row removed while its page opens, a part hidden without the game's art.
          if ((a.effect as KeyframeEffect).target?.checkVisibility()) a.commitStyles();
          a.cancel();
        }
        anims.current = [];
      });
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
      held.current = true;
      live = false;
      entered.current = ended ? undelayed(clip) : null;
      for (const a of anims.current) a.cancel();
      anims.current = [];
    };
  }, [controls, clip, opts.autoplay]);

  useEffect(() => {
    if (!clip.loop) return;
    const sync = () => {
      if (fxCalm()) {
        for (const a of anims.current) a.cancel();
        anims.current = [];
        return;
      }
      if (!held.current && !document.hidden && !anims.current.length) void controls.play();
      for (const a of anims.current) {
        if (document.hidden) a.pause();
        else if (!held.current && a.playState === 'paused') a.play();
      }
    };
    document.addEventListener('visibilitychange', sync);
    const calm = new MutationObserver(sync);
    for (const el of [document.documentElement, document.body]) calm.observe(el, { attributes: true, attributeFilter: ['data-reduce-motion'] });
    return () => {
      document.removeEventListener('visibilitychange', sync);
      calm.disconnect();
    };
  }, [clip.loop, controls]);

  return controls;
}
