import { getBridge } from './index';
import type { AgenticComplexBridge, StreamEvent, Unsubscribe } from './protocol';

interface Listener {
  onEvent: (e: StreamEvent) => void;
  onReload: () => void;
}

/** The page's one `/feed` subscription on a bridge, while anyone listens. */
let open: { bridge: AgenticComplexBridge; listeners: Set<Listener>; stop: Unsubscribe } | null = null;

/** Calls each listener, so one that throws does not keep the event from the others. */
function each(listeners: Set<Listener>, call: (l: Listener) => void) {
  for (const l of [...listeners]) {
    try {
      call(l);
    } catch (e) {
      console.error('feed listener failed', e);
    }
  }
}

/**
 * `feed.subscribe` shared by the page: the shell sends each event once per subscription, so the page's hooks listen on one.
 * The events the shell replays to a page's first subscription (what woke the bubble) reach those listening when it opens.
 */
export function subscribeFeed(onEvent: (e: StreamEvent) => void, onReload: () => void): Unsubscribe {
  const bridge = getBridge();
  const listener = { onEvent, onReload };
  if (open?.bridge !== bridge) {
    const listeners = new Set<Listener>([listener]);
    const fresh = { bridge, listeners, stop: () => {} };
    open = fresh;
    fresh.stop = bridge.feed.subscribe(
      (e) => each(listeners, (l) => l.onEvent(e)),
      () => each(listeners, (l) => l.onReload()),
    );
  } else open.listeners.add(listener);
  const mine = open;
  return () => {
    mine.listeners.delete(listener);
    if (mine.listeners.size > 0) return;
    mine.stop();
    if (open === mine) open = null;
  };
}
