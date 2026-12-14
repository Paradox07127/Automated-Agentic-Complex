// Mission panel clips on the tasks page: the list column comes in with missionIn, each row with missionCellIn, the detail with missionInfoIn.
import { useMemo, useRef, type RefObject } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { delayClip, pickTracks, useGameClip } from '../../ui';

const LIST_IN = pickTracks(gameClips.missionIn, ['list', 'listBody']);
/** The detail is one block here: it moves as the clip's body. */
const INFO_IN = pickTracks(gameClips.missionInfoIn, ['body']);

/** missionIn's list fade (`data-g="list"`) and its body's slide from the left (`data-g="listBody"`) under the returned node. */
export function useListIn<T extends Element>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useGameClip(LIST_IN, ref, { autoplay: true });
  return ref;
}

/** missionCellIn on a row (`data-g="cell"`), each row 35 ms after the one above. */
export function useRowIn<T extends Element>(index: number): RefObject<T | null> {
  const ref = useRef<T>(null);
  const clip = useMemo(() => delayClip(gameClips.missionCellIn, index * 35), [index]);
  useGameClip(clip, ref, { autoplay: true });
  return ref;
}

/** missionInfoIn's body track on the detail (`data-g="body"`); key the node to replay it. */
export function useInfoIn<T extends Element>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useGameClip(INFO_IN, ref, { autoplay: true });
  return ref;
}
