// The app's one `GET /feed` connection: its state, every event, and a reload after each `gap` or `reset`.
import { Backoff } from '../../common/agentd.ts';
import type { SSEEvent } from '../../common/c6.ts';
import type { Cancel, EventSource, StreamEvent } from '../../common/page.ts';
import type { AgentdConnection } from '../../common/runtime.ts';
import { FeedClient, FeedStatusError } from './client.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';

export class AgentStore implements EventSource {
  private connection: AgentdConnection = 'offline';
  private readonly onConnection: (c: AgentdConnection) => void;
  private readonly feed: FeedClient;
  private readonly log: (line: string) => void;
  /** `<stream_epoch>-<seq>` to resume after; undefined until a connection names one. */
  private lastEventID: string | undefined;
  private readonly subscribers = new Set<(e: StreamEvent) => void>();
  private readonly reloads = new Set<() => void>();

  /** `retryDelay(n)` is the wait in ms after the n-th failure in a row; `log` gets a subscriber's or reload's throw and
   *  why a stream ended; `onConnection` gets each connection state. */
  constructor(runtimePath: string, retryDelay = (n: number) => Backoff.delay(n) * 1000,
    log: (line: string) => void = (line) => console.error(line), onConnection: (c: AgentdConnection) => void = () => {}) {
    this.feed = new FeedClient(runtimePath, '/feed', log, retryDelay);
    this.log = log;
    this.onConnection = onConnection;
  }

  subscribe(onEvent: (e: StreamEvent) => void, onReload?: () => void): Cancel {
    this.subscribers.add(onEvent);
    const reloads = onReload && this.onReload(onReload);
    return () => {
      this.subscribers.delete(onEvent);
      reloads?.();
    };
  }

  onReload(onReload: () => void): Cancel {
    this.reloads.add(onReload);
    return () => { this.reloads.delete(onReload); };
  }

  /** While not connected, connects again now with the failures counted from zero. */
  start(): void {
    if (this.connection === 'connected') return;
    this.feed.start((e, cursor) => {
      this.lastEventID = cursor;
      this.receive(e);
    }, () => this.lastEventID, {
      onOpen: () => this.connect('connected'),
      onEnd: (e) => {
        if (e instanceof FeedStatusError && (e.status === 401 || e.status === 403)) {
          this.connect('unauthorized');
          return false;
        }
        this.connect('offline');
        return true;
      },
    });
  }

  stop(): void {
    this.feed.stop();
    this.connect('offline');
  }

  private connect(c: AgentdConnection): void {
    this.connection = c;
    this.onConnection(c);
  }

  private receive(e: SSEEvent): void {
    const event: StreamEvent = { event: e.event, id: e.id ?? null, data: e.data };
    // One handler's throw reaches neither the others nor the stream.
    const call = (what: string, f: () => void) => {
      try {
        f();
      } catch (err) {
        this.log(`feed ${what} threw on ${e.event}: ${errorText(err)}`);
        slip(err);
      }
    };
    for (const handler of [...this.subscribers]) call('subscriber', () => handler(event));
    if (e.event === 'gap' || e.event === 'reset') for (const handler of [...this.reloads]) call('reload', handler);
  }
}
