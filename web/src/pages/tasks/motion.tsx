// Mission panel clips on the tasks page: the list column comes in with missionIn, each row with missionCellIn, the detail with missionInfoIn.
import { useMemo, useRef, type RefObject } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { delayClip, pickTracks, useGameClip } from '../../ui';

/** missionIn's list fade (`data-g="list"`) and its body's slide from the left (`data-g="listBody"`). */
export const LIST_IN = pickTracks(gameClips.missionIn, ['list', 'listBody']);
/** missionInfoIn's body track (`data-g="body"`): the detail is one block here. */
export const INFO_IN = pickTracks(gameClips.missionInfoIn, ['body']);

/** Plays `clip` under the returned node as it mounts; key the node to replay it. */
export function useClipIn<T extends Element>(clip: GameClip): RefObject<T | null> {
  const ref = useRef<T>(null);
  useGameClip(clip, ref, { autoplay: true });
  return ref;
}

/** missionCellIn on a row (`data-g="cell"`), each row 35 ms after the one above. */
export const useRowIn = <T extends Element>(index: number): RefObject<T | null> => useClipIn<T>(useMemo(() => delayClip(gameClips.missionCellIn, index * 35), [index]));
