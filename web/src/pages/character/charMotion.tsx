// Game clips of the charinfo panel on the operator view; the stage's live preview is not driven here.
import { useEffect, useRef, type RefObject } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { useGameClip } from '../../ui';
import { isStill } from '../../ui/still';

/** charInfoIn on the operator view, charBasicIn on the stage column and charListIn on the roster, once on mount. */
export function useCharEntrance(op: RefObject<HTMLElement | null>, mid: RefObject<HTMLElement | null>, roster: RefObject<HTMLElement | null>) {
  useGameClip(gameClips.charInfoIn, op, { autoplay: !isStill() });
  useGameClip(gameClips.charBasicIn, mid, { autoplay: !isStill() });
  useGameClip(gameClips.charListIn, roster, { autoplay: !isStill() });
}

/** charBasicSwitch on the name plate (`root` under the stage column) when the current character changes. */
export function useSwitchFade(mid: RefObject<HTMLElement | null>, current: string) {
  const clip = useGameClip(gameClips.charBasicSwitch, mid);
  const last = useRef(current);
  useEffect(() => {
    if (last.current === current) return;
    last.current = current;
    void clip.play();
  }, [current, clip]);
}
