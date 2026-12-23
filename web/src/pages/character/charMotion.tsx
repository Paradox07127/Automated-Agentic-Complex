import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { useGameClip } from '../../ui';
import { animate, fxCalm } from '../../ui/fx';
import { isStill } from '../../ui/still';
import { runsEnd } from '../../ui/ToggleClip';

/** Up to this operator width the detail panel is a drawer over the stage (OperatorPart1.css). */
const DRAWER_MAX = 1040;

function runOn(el: Element | null | undefined, clip: GameClip, fill: FillMode): Animation[] {
  if (!el || fxCalm()) return [];
  return clip.tracks.flatMap((t) => animate(el, t.keyframes.map((k) => ({ offset: k.offset, easing: k.easing, [t.property]: k.value })), { duration: clip.duration, fill }) ?? []);
}

export function useDrawer(op: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(true);
  const runs = useRef<Animation[]>([]);
  const entering = useRef(false);
  const closing = useRef(false);
  const panel = () => op.current?.querySelector('[data-switch="panel"]');
  const narrow = () => (op.current?.getBoundingClientRect().width ?? Infinity) <= DRAWER_MAX;
  const stop = () => {
    for (const a of runs.current) a.cancel();
    runs.current = [];
    closing.current = false;
  };
  useLayoutEffect(() => {
    if (!open) return stop();
    if (!entering.current) return;
    entering.current = false;
    runs.current = runOn(panel(), gameClips.charRightIn, 'backwards');
  }, [open]);
  const toggle = () => {
    if (closing.current) {
      stop();
      runs.current = runOn(panel(), gameClips.charRightIn, 'backwards');
      return;
    }
    stop();
    if (!open) {
      entering.current = narrow();
      return setOpen(true);
    }
    const out = narrow() ? runOn(panel(), gameClips.charRightOut, 'forwards') : [];
    if (out.length === 0) return setOpen(false);
    runs.current = out;
    closing.current = true;
    void runsEnd(out).then(() => {
      if (runs.current === out) setOpen(false);
    });
  };
  const show = () => {
    stop();
    setOpen(true);
  };
  return { open, toggle, show };
}

export function useCharEntrance(op: RefObject<HTMLElement | null>, mid: RefObject<HTMLElement | null>, roster: RefObject<HTMLElement | null>) {
  useGameClip(gameClips.charInfoIn, op, { autoplay: !isStill() });
  useGameClip(gameClips.charBasicIn, mid, { autoplay: !isStill() });
  useGameClip(gameClips.charListIn, roster, { autoplay: !isStill() });
}

export function useSwitchFade(mid: RefObject<HTMLElement | null>, current: string) {
  const clip = useGameClip(gameClips.charBasicSwitch, mid);
  const last = useRef(current);
  useEffect(() => {
    if (last.current === current) return;
    last.current = current;
    void clip.play();
  }, [current, clip]);
}
