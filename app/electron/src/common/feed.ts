// The event sources pages subscribe to.
import type { Cancel, EventSource, StreamEvent } from './page.ts';

/** The app's one `/feed` follower (AgentStore): every event, and a reload after each `gap` or `reset`. */
export interface EventFeed {
  subscribe(onEvent: (e: StreamEvent) => void): Cancel;
  onReload(onReload: () => void): Cancel;
}

/** `/feed` for pages: the feed's events and its reloads. */
export class FeedSource implements EventSource {
  private readonly feed: EventFeed;

  constructor(feed: EventFeed) {
    this.feed = feed;
  }

  subscribe(onEvent: (e: StreamEvent) => void, onReload: () => void): Cancel {
    const events = this.feed.subscribe(onEvent);
    const reloads = this.feed.onReload(onReload);
    return () => {
      events();
      reloads();
    };
  }
}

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
