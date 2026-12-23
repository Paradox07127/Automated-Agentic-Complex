// The event sources pages subscribe to.
import type { Cancel, EventSource, StreamEvent } from './page.ts';

/** A stream without replay shared by its subscribers: `start` connects with the first, `stop` disconnects after the
 *  last is cancelled. `onReload` is never called. */
export class SharedSource implements EventSource {
  private readonly start: (emit: (e: StreamEvent) => void) => void;
  private readonly stop: () => void;
  private readonly subscribers = new Set<(e: StreamEvent) => void>();

  constructor(start: (emit: (e: StreamEvent) => void) => void, stop: () => void) {
    this.start = start;
    this.stop = stop;
  }

  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    this.subscribers.add(onEvent);
    if (this.subscribers.size === 1) this.start((e) => { for (const s of [...this.subscribers]) s(e); });
    return () => {
      if (this.subscribers.delete(onEvent) && this.subscribers.size === 0) this.stop();
    };
  }
}

/** A source with nothing to send yet: subscriptions are accepted and never called. */
export const silentSource: EventSource = { subscribe: () => () => {} };
