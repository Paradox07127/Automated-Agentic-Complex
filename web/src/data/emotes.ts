import { useEffect, useState } from 'react';
import { EMOTES_FILE, type Emote } from '../../../protocol/ui-bridge/desktop.mts';

const FILE = `/game-ui/${EMOTES_FILE}`;

/** Reads the game's emotes, `icon` as the address of the picture; empty without the game's art or when unreadable. */
export async function loadEmotes(): Promise<readonly Emote[]> {
  if (document.documentElement.dataset.kit === undefined) return [];
  try {
    const r = await fetch(FILE);
    if (!r.ok) return [];
    const file = (await r.json()) as { emotes: Emote[] };
    return file.emotes.map((e) => ({ ...e, icon: FILE.replace(/[^/]+$/, e.icon) }));
  } catch {
    return [];
  }
}

/** The emotes the user can send, `icon` as the address of the picture; none until they are read and in an app without the game's art. */
export function useEmotes(): readonly Emote[] {
  const [emotes, setEmotes] = useState<readonly Emote[]>([]);
  useEffect(() => {
    if (document.documentElement.dataset.kit === undefined) return;
    let live = true;
    void loadEmotes().then((list) => live && setEmotes(list));
    return () => { live = false; };
  }, []);
  return emotes;
}
