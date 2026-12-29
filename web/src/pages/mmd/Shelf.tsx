import type { ReactNode } from 'react';
import type { DancesPlay } from '../../../../protocol/ui-bridge/dances.mts';
import type { MmdMedia } from '../../../../protocol/ui-bridge/motion.mts';
import type { MmdEntry } from '../../bridge';
import type { Dances } from '../../features/character/useDances';

export interface ShelfProps {
  /** The library; undefined while it is read. */
  entries: MmdEntry[] | undefined;
  /** The current character, for `MmdEntry.failed`. */
  current: string;
  dances: Dances;
  /** The dance on the stage or, while the desktop plays one, that one. */
  shown: string | undefined;
  /** The dance `shown` moves: its row has the bars. */
  playing: boolean;
  /** The desktop plays: a click then only selects. */
  desk: boolean;
  /** Why nothing can be played now; null when it can. */
  playOff: string | null;
  /** Why the library cannot be changed now. */
  editOff: string | null;
  /** The import key beside the search field, and the large one of an empty library. */
  importKey: ReactNode;
  importFirst: ReactNode;
  /** The running import or its result, under the search field. */
  status: ReactNode;
  /** On the page's stage. */
  onPreview(id: string): void;
  /** On the desktop. */
  onPlay(o: DancesPlay): void;
  onToggle(): void;
  onSeek(byS: number): void;
  onOption(id: string, option: Pick<MmdMedia, 'useCamera' | 'footIk'>): void;
  onRename(entry: MmdEntry): void;
  onMedia(entry: MmdEntry): void;
  onRemove(entries: MmdEntry[]): void;
  /** The offsets of one dance, under its row while 偏移和脚部 IK is open. */
  offsets(entry: MmdEntry): ReactNode;
}

/** The library, 收藏, the user's lists and the queue, one at a time. */
export function Shelf(_: ShelfProps) {
  return null;
}
