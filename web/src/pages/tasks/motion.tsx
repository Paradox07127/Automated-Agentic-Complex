// Mission panel clips on the tasks page: the list column comes in with missionIn, each row with missionCellIn, the detail with missionInfoIn.
import { useMemo, useRef, type RefObject } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { delayClip, useGameClip } from '../../ui';

/** Plays `clip` under the returned node as it mounts; key the node to replay it. */
export function useClipIn<T extends Element>(clip: GameClip): RefObject<T | null> {
  const ref = useRef<T>(null);
  useGameClip(clip, ref, { autoplay: true });
  return ref;
}

/** missionCellIn on a row (`data-g="cell"`), each row 35 ms after the one above; the rows past the 20th, out of view, with it. */
export const useRowIn = <T extends Element>(index: number): RefObject<T | null> => useClipIn<T>(useMemo(() => delayClip(gameClips.missionCellIn, Math.min(index, 20) * 35), [index]));
