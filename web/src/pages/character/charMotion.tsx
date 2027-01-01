import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { useGameClip } from '../../ui';
import { animate, fxCalm } from '../../ui/fx';
import { runsEnd, startClip } from '../../ui/fx/ToggleClip';
import { keyframes } from '../../ui/fx/useGameClip';

/** Up to this operator width the detail panel is a drawer over the stage (Operator.module.css). */
const DRAWER_MAX = 1040;

function runOn(el: Element | null | undefined, clip: GameClip, fill: FillMode): Animation[] {
  if (!el || fxCalm()) return [];
  return clip.tracks.flatMap((t) => animate(el, keyframes(t), { duration: clip.duration, fill }) ?? []);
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
    // Wider than a drawer the panel stays beside her: closing it would show only once the window is narrow.
    if (open && !narrow()) return;
    stop();
    if (!open) {
      entering.current = narrow();
      return setOpen(true);
    }
    const out = runOn(panel(), gameClips.charRightOut, 'forwards');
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
  useGameClip(gameClips.charInfoIn, op, { autoplay: true });
  useGameClip(gameClips.charBasicIn, mid, { autoplay: true });
  useGameClip(gameClips.charListIn, roster, { autoplay: true });
}

export function useSwitchFade(mid: RefObject<HTMLElement | null>, current: string) {
  const last = useRef(current);
  useLayoutEffect(() => {
    if (last.current === current) return;
    last.current = current;
    startClip(gameClips.charBasicSwitch, mid.current);
  }, [current, mid]);
}
