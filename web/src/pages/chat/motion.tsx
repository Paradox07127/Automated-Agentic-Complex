// SNS chat motion: game clips of the contact panel (snsFriendIn, the contact cell's in and selected frame, dialog change, the empty dialog) and of message rows (snsCellIn).
import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { gameClips, type GameClip } from '../../design/gameClips.generated';
import { useGameClip } from '../../ui';
import chat from './Chat.module.css';

/** snsCellIn on a message row: the cell's fade, and its body's 11 px slide moved onto the whole row. */
const ROW_IN: GameClip = {
  ...gameClips.snsCellIn,
  tracks: gameClips.snsCellIn.tracks.filter((t) => t.key === 'cell' || t.key === 'cellBody').map((t) => ({ ...t, key: 'cell' })),
};
/** The user's rows sit on the right: the same slide from the right. */
const ROW_IN_SELF: GameClip = {
  ...ROW_IN,
  tracks: ROW_IN.tracks.map((t) => (t.property === 'translate' ? { ...t, keyframes: t.keyframes.map((k) => ({ ...k, value: String(k.value).replace(/^-/, '') })) } : t)),
};

/** A message row (`data-g="cell"`) that came in while the page was open plays ROW_IN, or ROW_IN_SELF for the user's. */
export function useRowIn<T extends Element>(fresh: boolean, mine = false): RefObject<T | null> {
  const ref = useRef<T>(null);
  useGameClip(mine ? ROW_IN_SELF : ROW_IN, ref, { autoplay: fresh });
  return ref;
}

/** Plays a clip under root once, on mount; unmounting drops it. */
function Play({ clip, root }: { clip: GameClip; root: RefObject<Element | null> }) {
  useGameClip(clip, root, { autoplay: true });
  return null;
}

/** snsFriendIn on the list and dialog columns; snsDialogChange on head, messages and composer after each switch of conversation. */
export function useChatMotion(conv: string | null, still: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsFriendIn, ref, { autoplay: !still });
  const [seen, setSeen] = useState({ conv, switched: false });
  if (seen.conv !== conv) setSeen({ conv, switched: seen.switched || seen.conv != null });
  const node = seen.switched && conv != null && !still ? <Play key={conv} clip={gameClips.snsDialogChange} root={ref} /> : null;
  return { ref, node };
}

/** snsCellIn on every contact cell under root, once they are there. */
export function CellsIn({ root }: { root: RefObject<Element | null> }) {
  return <Play clip={gameClips.snsCellIn} root={root} />;
}

/** No conversation: snsEmptyIn's backdrop mask and tips bar around the empty state. */
export function ChatEmpty({ still, children }: { still: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsEmptyIn, ref, { autoplay: !still });
  return (
    <div ref={ref} className={chat.empty}>
      <i className={chat.emptyMask} data-g="mask" aria-hidden="true" />
      <div className={chat.tips} data-g="tips">
        {children}
      </div>
    </div>
  );
}
