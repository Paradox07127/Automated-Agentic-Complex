import { useEffect, type RefObject } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { useGameClip } from '../../ui';

/** watchLoop on the rings under root: it runs while `on` and holds where it stands otherwise, so losing focus does
 *  not snap the rings back. */
export function Sway({ root, on }: { root: RefObject<HTMLElement | null>; on: boolean }) {
  const clip = useGameClip(gameClips.watchLoop, root);
  useEffect(() => {
    if (on) void clip.play();
    else clip.pause();
  }, [clip, on]);
  return null;
}
