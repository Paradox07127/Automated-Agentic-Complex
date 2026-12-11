// The event sources pages subscribe to: `/feed` and `/diag/stream` shared by its subscribers.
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
  private subscribers: { id: number; onEvent: (e: StreamEvent) => void }[] = [];
  private lastId = 0;

  constructor(start: (emit: (e: StreamEvent) => void) => void, stop: () => void) {
    this.start = start;
    this.stop = stop;
  }

  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    const id = ++this.lastId;
    this.subscribers.push({ id, onEvent });
    if (this.subscribers.length === 1) this.start((e) => { for (const s of [...this.subscribers]) s.onEvent(e); });
    let cancelled = false;
    return () => {
      if (cancelled) return;
      cancelled = true;
      this.subscribers = this.subscribers.filter((s) => s.id !== id);
      if (this.subscribers.length === 0) this.stop();
    };
  }
}

/** A source with nothing to send yet: subscriptions are accepted and never called. */
export const silentSource: EventSource = { subscribe: () => () => {} };
