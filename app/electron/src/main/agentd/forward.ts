// What the renderer link hands agentd: `trace` events in batches, and her receipts, states, actions, motion requests,
// reactions and drags as posts.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Body, BodyAction, BodyState, ReactionTrigger } from '../../common/c3.ts';
import type { A2c } from '../../common/c3.generated.ts';
import { markNow, type Mark } from '../../common/turn-marks.ts';

/** `flushAfter` in seconds. */
export const TRACE_FORWARD = { batchSize: 200, flushAfter: 0.5, maxBuffered: 2000 } as const;

type Event = Record<string, unknown>;

/** Batches T1 events, holding them while agentd is unreachable. */
class TraceForwarder {
  private readonly epoch: number;
  private readonly send: (events: Event[]) => Promise<number>;
  private readonly ready: () => boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private buffer: Event[] = [];
  /** After a failed send the next one waits for the timer. */
  private failed = false;
  private sending = false;
  /** Events beyond `maxBuffered`, for the next `trace.dropped`. */
  private dropped: { count: number; since: string } | null = null;
  private seq = 0;

  /** `epoch` is the `producer_epoch` of its own (`companion`) events; `send` resolves to the HTTP status, 0 on failure;
   *  while `ready` is false nothing is sent and the events wait. */
  constructor(epoch: number, send: (events: Event[]) => Promise<number>, ready: () => boolean) {
    this.epoch = epoch;
    this.send = send;
    this.ready = ready;
  }

  stop(): void {
    clearTimeout(this.timer ?? undefined);
  }

  add(events: Event[]): void {
    this.buffer.push(...events);
    this.trim();
    this.next();
  }

  /** Queues its own (`companion`) event `kind` of turn `turnId` that happened at `at`. */
  emit(kind: string, traceId: string, turnId: string, generation: number, at: Mark): void {
    this.add([this.event(kind, traceId, turnId, generation, at, {})]);
  }

  private trim(): void {
    const over = this.buffer.length - TRACE_FORWARD.maxBuffered;
    if (over <= 0) return;
    this.buffer.splice(0, over);
    this.dropped = { count: (this.dropped?.count ?? 0) + over, since: this.dropped?.since ?? new Date().toISOString() };
  }

  /** Sends a full batch now, a smaller one TRACE_FORWARD.flushAfter after its first event. */
  private next(): void {
    if (this.buffer.length === 0 || this.sending) return;
    if (this.buffer.length >= TRACE_FORWARD.batchSize && !this.failed && this.ready()) return this.flush();
    this.timer ??= setTimeout(() => {
      this.timer = null;
      if (this.ready()) this.flush();
      else this.next();
    }, TRACE_FORWARD.flushAfter * 1000).unref();
  }

  private flush(): void {
    if (this.sending || this.buffer.length === 0) return;
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
    const report = this.dropped, taken = this.buffer.splice(0, TRACE_FORWARD.batchSize - (report ? 1 : 0));
    this.dropped = null;
    this.sending = true;
    void this.send(report ? [this.event('trace.dropped', randomUUID(), null, null, markNow(), report), ...taken] : taken).then((status) => {
      this.sending = false;
      // 400 and 413 are the batch's own fault: sent again it would hold back every event after it.
      this.failed = (status < 200 || status >= 300) && status !== 400 && status !== 413;
      if (this.failed) {
        this.buffer.unshift(...taken);
        if (report) this.dropped = { count: report.count + (this.dropped?.count ?? 0), since: report.since };
        this.trim();
      }
      this.next();
    });
  }

  private event(kind: string, traceId: string, turnId: string | null, generation: number | null, at: Mark, attrs: Event): Event {
    this.seq += 1;
    return { v: 1, event_id: randomUUID(), trace_id: traceId, turn_id: turnId, turn_generation: generation,
      span_id: randomBytes(8).toString('hex'), parent_span_id: null, causation_id: null, producer: 'companion',
      producer_epoch: this.epoch, seq: this.seq, kind, t_wall: new Date(at.wall * 1000).toISOString(),
      t_mono_ms: at.monoMs, status: 'ok', attrs };
  }
}

interface ForwardPorts {
  /** The `producer_epoch` of the shell's own events: the app's launch in Unix ms. */
  epoch: number;
  /** A C6 POST; status 0 when it could not be made. */
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** The hostlink log. */
  log(line: string): void;
  agentdRunning(): boolean;
}

/** ms between posts of a body_state agentd refused. */
const BODY_STATE_RETRY_MS = 1000;

/** The receivers of HostLink's messages for agentd. */
export function agentdForwarding(o: ForwardPorts) {
  // A batch sent again logs only when its status differs from the last one's.
  let lastStatus = 200, stopped = false;
  const trace = new TraceForwarder(o.epoch, async (events) => {
    const { status, body } = await o.post('/trace/events', { events });
    const rejected = (body as { rejected?: unknown } | null)?.rejected;
    if (Array.isArray(rejected) && rejected.length > 0) {
      o.log(`trace forward events=${events.length} rejected=${rejected.length} error=${String((rejected[0] as { error?: unknown } | null)?.error ?? '')}`);
    }
    if (status === 400 || status === 413) {
      o.log(`trace forward events=${events.length} status=${status} dropped`);
    } else if (status !== lastStatus) {
      o.log(`trace forward events=${events.length} status=${status}`);
      lastStatus = status;
    }
    return status;
  }, () => !stopped && o.agentdRunning());
  /** Logs `what` when the answer is not `ok`. */
  const post = async (path: string, body: unknown, ok: number, what: string): Promise<number> => {
    if (stopped) return 0;
    const { status } = await o.post(path, body);
    if (status !== ok) o.log(`${what} status=${status}`);
    return status;
  };
  // Receipts, states and actions reach agentd in the order she sent them.
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = (send: () => unknown) => { tail = tail.then(send); };
  const queued = (path: string, body: unknown, ok: number, what: string) => inOrder(() => post(path, body, ok, what));
  // The renderer link's latest body_state: agentd forgets it when her capabilities arrive, and the renderer sends one
  // only when it changes, so one agentd refused goes again while it is the latest.
  let latest: BodyState | null = null;
  // One more at each lost link: what a lost link's renderer sent no longer holds.
  let link = 0;
  /** `missed`: the post before this one did not reach agentd. */
  const postBody = (state: BodyState, missed = false) => {
    const sentLink = link;
    inOrder(async () => {
      // Before agentd runs her latest waits for bodyStateAgain, which follows her capabilities in its run.
      if (sentLink !== link || !o.agentdRunning()) return;
      const status = await post('/behavior/body_state', state, 204, `body_state forward rev=${state.rev}`);
      // 400 is the state's own fault; agentd unreachable twice in a row (0) gets it again once its capabilities arrive.
      if (stopped || status === 204 || status === 400 || (status === 0 && missed)) return;
      setTimeout(() => { if (latest === state && sentLink === link) postBody(state, status === 0); }, BODY_STATE_RETRY_MS);
    });
  };
  const record = (kind: ReactionTrigger | 'drag') => { void post('/interaction/record', { kind }, 204, `record forward kind=${kind}`); };
  return {
    onTrace: (events: A2c['trace']['events']) => trace.add(events),
    /** A `ui.*` mark of a line the shell handed to agentd. */
    mark: (kind: string, traceId: string, turnId: string, generation: number, at: Mark) => trace.emit(kind, traceId, turnId, generation, at),
    onBehaviorReceipt: (m: Body<A2c['behavior_receipt']>) =>
      queued('/behavior/receipts', m, 200, `behavior receipt forward behavior_id=${m.behavior_id}`),
    onMotionState: (m: Body<A2c['motion_state']>) =>
      queued('/behavior/motion_state', m, 204, `motion_state forward behavior_id=${m.behavior_id} phase=${m.phase}`),
    onUnitState: (m: Body<A2c['unit_state']>) =>
      queued('/behavior/unit_states', m, 200, `unit_state forward behavior_id=${m.behavior_id} phase=${m.phase}`),
    onBodyState: (state: BodyState) => {
      latest = state;
      postBody(state);
    },
    /** After PUT /behavior/capabilities answers 2xx. */
    bodyStateAgain: () => {
      if (latest !== null) postBody(latest);
    },
    linkLost: () => {
      latest = null;
      link += 1;
    },
    onBodyAction: (m: BodyAction) => {
      const sentLink = link;
      inOrder(() => sentLink === link && post('/behavior/body_action', m, 204, `body_action forward kind=${m.kind} phase=${m.phase}`));
    },
    /** In the same order: agentd's stand-down starts before her user `started` and ends after it. */
    onUserPlay: (playing: boolean) => queued('/behavior/user_play', { playing }, 204, `user_play forward playing=${playing}`),
    onMotionRequest: (m: Body<A2c['motion_request']>) => {
      void post('/motions/generate', m, 202, `motion request forward request_id=${m.request_id}`);
    },
    onReaction: record,
    onDragBegin: () => record('drag'),
    stop: () => {
      stopped = true;
      trace.stop();
    },
  };
}
