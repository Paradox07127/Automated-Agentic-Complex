// The app's one `GET /feed` connection: its connection state for `agentd.connection`, every event for
// the pages' `feed.subscribe`, and a reload after each `gap` or `reset`.
import { Backoff } from '../../common/agentd.ts';
import type { EventFeed } from '../../common/feed.ts';
import type { Cancel, StreamEvent } from '../../common/page.ts';
import { FeedClient, FeedStatusError } from './client.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export type Connection = 'offline' | 'connected' | 'unauthorized';

export class AgentStore implements EventFeed {
  connection: Connection = 'offline';
  private readonly feed: FeedClient;
  private readonly log: (line: string) => void;
  /** `<stream_epoch>-<seq>` to resume after; undefined until a connection names one. */
  private lastEventID: string | undefined;
  private subscribers = new Map<number, (e: StreamEvent) => void>();
  private reloads = new Map<number, () => void>();
  private lastId = 0;
  private following = false;

  /** `retryDelay(n)` is the wait in ms after the n-th failure in a row; `log` gets a subscriber's or reload's throw and
   *  why a stream ended. */
  constructor(runtimePath: string, retryDelay = (n: number) => Backoff.delay(n) * 1000,
    log: (line: string) => void = (line) => console.error(line)) {
    this.feed = new FeedClient(runtimePath, '/feed', log, retryDelay);
    this.log = log;
  }

  subscribe(onEvent: (e: StreamEvent) => void): Cancel {
    const id = ++this.lastId;
    this.subscribers.set(id, onEvent);
    return () => { this.subscribers.delete(id); };
  }

  onReload(onReload: () => void): Cancel {
    const id = ++this.lastId;
    this.reloads.set(id, onReload);
    return () => { this.reloads.delete(id); };
  }

  /** While not connected, connects again now with the failures counted from zero. */
  start(): void {
    if (this.following && this.connection === 'connected') return;
    this.following = true;
    this.feed.start((e, cursor) => {
      this.lastEventID = cursor;
      this.receive(e);
    }, () => this.lastEventID, {
      onOpen: () => { this.connection = 'connected'; },
      onEnd: (e) => {
        if (e instanceof FeedStatusError && (e.status === 401 || e.status === 403)) {
          this.connection = 'unauthorized';
          this.following = false;
          return false;
        }
        this.connection = 'offline';
        return true;
      },
    });
  }

  stop(): void {
    this.feed.stop();
    this.following = false;
    this.connection = 'offline';
  }

  private receive(e: { event: string; id?: string; data: string }): void {
    const event: StreamEvent = { event: e.event, id: e.id ?? null, data: e.data };
    // One handler's throw reaches neither the others nor the stream.
    const call = (what: string, f: () => void) => {
      try {
        f();
      } catch (err) {
        this.log(`feed ${what} threw on ${e.event}: ${errorText(err)}`);
      }
    };
    for (const handler of [...this.subscribers.values()]) call('subscriber', () => handler(event));
    if (e.event === 'gap' || e.event === 'reset') for (const handler of [...this.reloads.values()]) call('reload', handler);
  }
}
