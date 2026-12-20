// What the renderer link hands agentd: `trace` events batched for `POST /trace/events`, behavior receipts to
// `POST /behavior/receipts`, motion states to `POST /behavior/motion_state`, unit states to `POST /behavior/unit_states`, body states to `POST /behavior/body_state`
// and body actions to `POST /behavior/body_action` in the order she sent them, with the user's plays to
// `POST /behavior/user_play`, motion requests to `POST /motions/generate`, her reactions and drags to
// `POST /interaction/record`.
import { randomBytes, randomUUID } from 'node:crypto';
import type { BodyAction, BodyState, ReactionTrigger } from '../../common/c3.ts';
import { sleep } from '../../common/sleep.ts';
import type { Mark } from '../../common/turn-marks.ts';
import { errorText } from '../../common/error-text.ts';

/** `flushAfter` in seconds. */
export const TRACE_FORWARD = { batchSize: 200, flushAfter: 0.5, maxBuffered: 2000 } as const;

type Event = Record<string, unknown>;

/** Batches T1 events, holding them while agentd is unreachable. */
export class TraceForwarder {
  private readonly epoch: number;
  private readonly send: (events: Event[]) => Promise<number>;
  private readonly clock: () => number;
  private readonly ready: () => boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private buffer: Event[] = [];
  /** When the oldest event waiting for the next batch entered the buffer. */
  private firstAt: number | null = null;
  /** After a failed send nothing goes out before this. */
  private retryAt = -Infinity;
  private sending = false;
  private dropped = 0;
  private droppedSince: string | null = null;
  private seq = 0;

  /** `epoch` is the `producer_epoch` of its own (`companion`) events; `send` resolves to the HTTP status, 0 on failure;
   *  `clock` is in seconds; while `ready` is false nothing is sent and the events wait. */
  constructor(epoch: number, send: (events: Event[]) => Promise<number>, clock = () => Date.now() / 1000, ready = () => true) {
    this.epoch = epoch;
    this.send = send;
    this.clock = clock;
    this.ready = ready;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  add(events: Event[]): void {
    if (events.length === 0) return;
    this.firstAt ??= this.clock();
    this.buffer.push(...events);
    this.trim();
    if (this.buffer.length >= TRACE_FORWARD.batchSize) this.flush();
    else if (this.firstAt !== null) this.schedule(this.firstAt + TRACE_FORWARD.flushAfter - this.clock());
  }

  /** Queues its own (`companion`) event `kind` of turn `turnId` that happened at `at`. */
  emit(kind: string, traceId: string, turnId: string, generation: number, at: Mark): void {
    this.add([this.event(kind, traceId, turnId, generation, at, {})]);
  }

  tick(): void {
    if (this.firstAt === null) return;
    const wait = Math.max(this.firstAt + TRACE_FORWARD.flushAfter, this.retryAt) - this.clock();
    // A timer can fire before `clock` reaches the time it was set for; it is set again so the batch is not left behind.
    if (wait > 0) this.schedule(wait);
    else this.flush();
  }

  /** Drops the oldest events beyond `maxBuffered`, counting them for the next `trace.dropped`. */
  private trim(): void {
    const over = this.buffer.length - TRACE_FORWARD.maxBuffered;
    if (over <= 0) return;
    this.buffer.splice(0, over);
    if (this.dropped === 0) this.droppedSince = new Date(this.clock() * 1000).toISOString();
    this.dropped += over;
  }

  private schedule(delayS: number): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
    }, Math.max(0, Math.ceil(delayS * 1000)));
    this.timer.unref();
  }

  private flush(): void {
    if (this.sending || this.buffer.length === 0 || this.clock() < this.retryAt) return;
    if (!this.ready()) {
      this.schedule(TRACE_FORWARD.flushAfter);
      return;
    }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const taken = this.buffer.splice(0, this.dropped > 0 ? TRACE_FORWARD.batchSize - 1 : TRACE_FORWARD.batchSize);
    const report = this.dropped > 0 ? { count: this.dropped, since: this.droppedSince ?? new Date(this.clock() * 1000).toISOString() } : null;
    this.dropped = 0;
    this.droppedSince = null;
    const batch = [...(report ? [this.droppedEvent(report.count, report.since)] : []), ...taken];
    this.firstAt = this.buffer.length === 0 ? null : this.clock();
    this.sending = true;
    void this.send(batch).catch(() => 0).then((status) => this.finished(status, taken, report));
  }

  private finished(status: number, taken: Event[], report: { count: number; since: string } | null): void {
    this.sending = false;
    // 400 and 413 are the batch's own fault: sent again it would hold back every event after it.
    if ((status < 200 || status >= 300) && status !== 400 && status !== 413) {
      // The events go back in front in their order; the drop count is reported again with the next batch.
      this.buffer = [...taken, ...this.buffer];
      if (report) {
        this.dropped += report.count;
        this.droppedSince = report.since;
      }
      this.trim();
      this.firstAt ??= this.clock();
      this.retryAt = this.clock() + TRACE_FORWARD.flushAfter;
      this.schedule(TRACE_FORWARD.flushAfter);
      return;
    }
    if (this.buffer.length >= TRACE_FORWARD.batchSize) this.flush();
    else if (this.buffer.length > 0 && this.firstAt !== null) this.schedule(this.firstAt + TRACE_FORWARD.flushAfter - this.clock());
  }

  /** Its own T1 `trace.dropped` event. */
  private droppedEvent(count: number, since: string): Event {
    return this.event('trace.dropped', randomUUID(), null, null, { wall: this.clock(), monoMs: Math.floor(performance.now()) }, { count, since });
  }

  private event(kind: string, traceId: string, turnId: string | null, generation: number | null, at: Mark, attrs: Event): Event {
    this.seq += 1;
    return { v: 1, event_id: randomUUID(), trace_id: traceId, turn_id: turnId, turn_generation: generation,
      span_id: randomBytes(8).toString('hex'), parent_span_id: null, causation_id: null, producer: 'companion',
      producer_epoch: this.epoch, seq: this.seq, kind, t_wall: new Date(at.wall * 1000).toISOString(),
      t_mono_ms: at.monoMs, status: 'ok', attrs };
  }
}

export interface ForwardPorts {
  /** The TraceForwarder's `producer_epoch`: the app's launch in Unix ms. */
  epoch: number;
  /** A C6 POST; status 0 when it could not be made. */
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** The hostlink log. */
  log(line: string): void;
  /** The pause before a refused body_state is posted again; tests skip it. */
  wait?(ms: number): Promise<void>;
  /** agentd is running; absent is true. */
  agentdRunning?(): boolean;
}

/** ms between posts of a body_state agentd refused. */
export const BODY_STATE_RETRY_MS = 1000;

/** Maximum queued forwarding posts; when saturated, the oldest non-critical state update is dropped. */
export const MAX_FORWARD_QUEUE = 512;

/** HostLink's `onTrace`, `onBehaviorReceipt`, `onMotionState`, `onUnitState`, `onBodyState`, `onBodyAction`, `onMotionRequest`, `onReaction`
 *  and `onDragBegin`. */
export function agentdForwarding(o: ForwardPorts) {
  // A batch sent again logs only when its status differs from the last one's.
  let lastStatus = 200;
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
  }, undefined, () => o.agentdRunning?.() ?? true);
  const queue: { critical: boolean; run: () => Promise<void> }[] = [];
  let scheduled = false;
  let draining = false;
  let stopped = false;
  const drain = async () => {
    scheduled = false;
    if (draining) return;
    draining = true;
    try {
      while (!stopped && queue.length > 0) {
        const next = queue.shift()!;
        try {
          await next.run();
        } catch (e) {
          o.log(`forward error: ${errorText(e)}`);
        }
      }
    } finally {
      draining = false;
      if (!stopped && queue.length > 0 && !scheduled) {
        scheduled = true;
        queueMicrotask(() => { void drain(); });
      }
    }
  };
  const enqueue = (critical: boolean, run: () => Promise<void>) => {
    if (stopped) return;
    if (queue.length >= MAX_FORWARD_QUEUE) {
      const dropAt = queue.findIndex((item) => !item.critical);
      queue.splice(dropAt >= 0 ? dropAt : 0, 1);
    }
    queue.push({ critical, run });
    if (!draining && !scheduled) {
      scheduled = true;
      queueMicrotask(() => { void drain(); });
    }
  };
  // The renderer link's latest body_state: agentd forgets her body_state when her capabilities arrive, and the
  // renderer sends one only when it changes, so one agentd refused goes again while it is the latest.
  let body: BodyState | null = null;
  // One more at each lost link: what a lost link's renderer sent no longer holds.
  let link = 0;
  const wait = o.wait ?? sleep;
  /** `missed`: the post before this one did not reach agentd. */
  const postBody = (state: BodyState, missed = false) => {
    const sentLink = link;
    enqueue(false, async () => {
      // Before agentd runs her latest waits for bodyStateAgain, which follows her capabilities in its run.
      if (stopped || sentLink !== link || !(o.agentdRunning?.() ?? true)) return;
      const { status } = await o.post('/behavior/body_state', state);
      if (status === 204) return;
      o.log(`body_state forward rev=${state.rev} status=${status}`);
      // 400 is the state's own fault; agentd unreachable twice in a row (0) gets it again once its capabilities arrive
      if (!stopped && status !== 400 && !(status === 0 && missed)) {
        void wait(BODY_STATE_RETRY_MS).then(() => { if (!stopped && body === state && sentLink === link) postBody(state, status === 0); });
      }
    });
  };
  const record = (kind: ReactionTrigger | 'drag') => {
    if (stopped) return;
    void o.post('/interaction/record', { kind }).then(({ status }) => {
      if (status !== 204) o.log(`record forward kind=${kind} status=${status}`);
    });
  };
  return {
    onTrace: (events: Event[]) => { if (!stopped) trace.add(events); },
    /** TurnMarks' emit: a `ui.*` mark of a line the shell handed to agentd. */
    mark: (kind: string, traceId: string, turnId: string, generation: number, at: Mark) => { if (!stopped) trace.emit(kind, traceId, turnId, generation, at); },
    onBehaviorReceipt: (body: Event) => {
      enqueue(true, async () => {
        const { status } = await o.post('/behavior/receipts', body);
        if (status !== 200) o.log(`behavior receipt forward behavior_id=${String(body.behavior_id ?? '')} status=${status}`);
      });
    },
    onMotionState: (body: Event) => {
      enqueue(false, async () => {
        const { status } = await o.post('/behavior/motion_state', body);
        if (status !== 204) o.log(`motion_state forward behavior_id=${String(body.behavior_id)} phase=${String(body.phase)} status=${status}`);
      });
    },
    onUnitState: (body: Event) => {
      enqueue(false, async () => {
        const { status } = await o.post('/behavior/unit_states', body);
        if (status !== 200) o.log(`unit_state forward behavior_id=${String(body.behavior_id)} phase=${String(body.phase)} status=${status}`);
      });
    },
    onBodyState: (state: BodyState) => {
      body = state;
      postBody(state);
    },
    /** After PUT /behavior/capabilities answers 2xx. */
    bodyStateAgain: () => {
      if (body !== null) postBody(body);
    },
    /** The renderer link is lost: its body_state no longer holds. */
    linkLost: () => {
      body = null;
      link += 1;
    },
    onBodyAction: (body: BodyAction) => {
      const sentLink = link;
      enqueue(true, async () => {
        if (sentLink !== link) return;
        const { status } = await o.post('/behavior/body_action', body);
        if (status !== 204) o.log(`body_action forward kind=${body.kind} phase=${body.phase} status=${status}`);
      });
    },
    /** HostLink's `onUserPlay`, in the same queue: agentd's stand-down starts before her user `started` and ends after it. */
    onUserPlay: (playing: boolean) => {
      enqueue(true, async () => {
        const { status } = await o.post('/behavior/user_play', { playing });
        if (status !== 204) o.log(`user_play forward playing=${playing} status=${status}`);
      });
    },
    onMotionRequest: (body: Event) => {
      if (stopped) return;
      void o.post('/motions/generate', body).then(({ status }) => {
        if (status !== 202) o.log(`motion request forward request_id=${String(body.request_id ?? '')} status=${status}`);
      });
    },
    onReaction: record,
    onDragBegin: () => record('drag'),
    stop: () => {
      stopped = true;
      queue.length = 0;
      trace.stop();
    },
  };
}
