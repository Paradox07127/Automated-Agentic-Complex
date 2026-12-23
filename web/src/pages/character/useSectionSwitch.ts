// The game's section switch (PhaseCharInfo.OnPageChange) without its out clip and wait: the new section plays its in clip at once,
// from a part of the way in, so that the first frame shows it.
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { gameClips as c, type GameClip } from '../../design/gameClips.generated';
import { fxCalm, playOnce } from '../../ui/fx';
import { keyframes, targets } from '../../ui/fx/useGameClip';

/** Where in its clip the panel or the band starts: at the clip's own start it is not visible. */
const LEAD = 0.4;
/** charRowIn holds this long before its rows move, in ms. */
const ROW_HOLD = 183;
/** charRowIn starts its five rows 50 ms apart; later rows start with the fifth. */
const ROW = 50;
const ROWS_STAGGERED = 5;
const ROW_SEL = '[data-motion], [data-look], [data-layer], [id^="set-"]';

const INFO = ':scope [data-stage][data-mode="overview"] > [data-g="info"]';
const PANEL = '[data-switch="panel"]';
const BAND = '[data-switch="band"]';

/** Plays `tracks` of the clip on el: those of `key`, or with no key every one on its `[data-g]` nodes under el. */
const play = (el: Element, clip: GameClip, key?: string, delay = 0, tracks = clip.tracks): Animation[] =>
  tracks.flatMap((t) => (key == null ? targets(el, t.key) : t.key === key ? [el] : []).flatMap((node) => playOnce(node, keyframes(t), { duration: clip.duration, delay }) ?? []));

function rows(el: Element): Element[] {
  const box = el.getBoundingClientRect();
  return [...el.querySelectorAll(ROW_SEL)].filter((r) => {
    const b = r.getBoundingClientRect();
    return b.height > 0 && b.bottom > box.top && b.top < box.bottom;
  });
}

/** Plays the in clips of the section under root whenever `key` changes; a new switch cancels the clips still running. */
export function useSectionSwitch(key: string, root: RefObject<HTMLElement | null>): void {
  const last = useRef(key);
  const runs = useRef<Animation[]>([]);
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    for (const a of runs.current) a.cancel();
    runs.current = [];
    const el = root.current;
    if (!el || fxCalm()) return;
    const [info, panel, band] = [INFO, PANEL, BAND].map((sel) => el.querySelector(sel));
    // Set before anything reads layout, so the stage's transition starting in this frame takes it.
    const longest = Math.max(info ? c.charBasicIn.duration : 0, panel ? c.charRightIn.duration : 0, band ? c.charListNewIn.duration : 0);
    if (longest) el.style.setProperty('--switch-in', `${Math.round(longest)}ms`);
    if (info) runs.current.push(...play(info, c.charBasicIn));
    if (band) runs.current.push(...play(band, c.charListNewIn, 'band', -LEAD * c.charListNewIn.duration));
    if (panel) {
      for (const b of panel.children) runs.current.push(...play(b, c.charRightIn, 'panel', -LEAD * c.charRightIn.duration));
      // The rows only slide: their own fade on top of the panel's would hide them for longer.
      const slide = c.charRowIn.tracks.filter((t) => t.property === 'translate');
      rows(panel).forEach((r, i) => runs.current.push(...play(r, c.charRowIn, 'row', ROW * Math.min(i, ROWS_STAGGERED - 1) - ROW_HOLD, slide)));
    }
  }, [key, root]);
}
