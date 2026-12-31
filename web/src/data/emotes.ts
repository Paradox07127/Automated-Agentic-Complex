import { useEffect, useState } from 'react';
import { EMOTES_FILE, type Emote } from '../../../protocol/ui-bridge/desktop.mts';

const FILE = `/game-ui/${EMOTES_FILE}`;

/** The emotes the user can send, `icon` as the address of the picture; none until they are read and in an app without the game's art. */
export function useEmotes(): readonly Emote[] {
  const [emotes, setEmotes] = useState<readonly Emote[]>([]);
  useEffect(() => {
    if (document.documentElement.dataset.kit === undefined) return;
    let live = true;
    void fetch(FILE).then((r) => r.json()).then((file: { emotes: Emote[] }) => live && setEmotes(file.emotes.map((e) => ({ ...e, icon: FILE.replace(/[^/]+$/, e.icon) }))));
    return () => { live = false; };
  }, []);
  return emotes;
}
