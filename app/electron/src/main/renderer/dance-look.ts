// The look of a dance that has its own, on the desktop: the renderer gets it as the dance starts, and the user's own back after it.
import type { HostLink } from './link.ts';

/** `send`: the live render values as they are now (sendLiveRender). `changed`: a dance's look did. */
export function followDanceLook(link: Pick<HostLink, 'danceLook' | 'on'>, send: () => void): { changed(): void } {
  let worn = '{}';
  const changed = () => {
    const now = JSON.stringify(link.danceLook);
    if (now === worn) return;
    worn = now;
    send();
  };
  link.on((e) => {
    // A new renderer starts with the user's own.
    if (e.kind === 'lost') worn = '{}';
    else if (e.kind === 'message' && e.message.type === 'action_played') changed();
  });
  return { changed };
}
