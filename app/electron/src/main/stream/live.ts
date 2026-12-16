// The live screen session's pictures over the platform helper: while agentd runs with the screen_live plug-in on and its
// live session is on, one `stream.start` follows the user's front window, and each `stream.frame` goes to
// `POST /live/frame`. Frames stay in memory only; logs carry window ids and reasons, never titles or pictures.
import { type AttentionSample, type BlacklistRules, decodeRect, type Rect } from '../../common/attention.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { readGate } from '../../common/capture-rules.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';
import { type AgentdReply, OwnCapture } from '../../common/screen-context.ts';

export interface LiveStreamPorts {
  helper: { request(op: string, params?: Record<string, unknown>): Promise<HelperAnswer> };
  agentd: Pick<AgentdApi, 'json'>;
  /** Subscribes to agentd's `/feed` events and to its reloads after a gap or reset; returns the unsubscribe. */
  feed(onEvent: (e: { event: string; data: string }) => void, onReload: () => void): () => void;
  /** Whether agentd runs with the screen_live plug-in on. */
  enabled(): boolean;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** This shell's processes (main and helper), never streamed. */
  ownPids(): readonly number[];
  /** agentd's screen intake is paused, or not yet confirmed on. */
  paused(): boolean;
  /** Unix milliseconds. */
  now(): number;
  log(line: string): void;
}

interface Frame { windowId: number; width: number; height: number; bounds: Rect; capturedAt: number; changeRatio: number; jpeg: string }

/** A `stream.frame` event's data, or null when a field is missing or of another type. */
export function streamFrame(data: Record<string, unknown>): Frame | null {
  const bounds = decodeRect(data.bounds);
  const { window_id: windowId, width, height, captured_at: capturedAt, change_ratio: changeRatio, jpeg } = data;
  if (bounds === null || typeof windowId !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || typeof capturedAt !== 'number' || typeof changeRatio !== 'number' || typeof jpeg !== 'string') return null;
  return { windowId, width, height, bounds, capturedAt, changeRatio, jpeg };
}

/** The window streamed; `stopped` once its start failed or it ended, which leaves it the target until the front window
 *  changes. */
interface Target { pid: number; windowId: number; stopped: boolean }

export class LiveStream {
  private readonly ports: LiveStreamPorts;
  private readonly own = new OwnCapture();
  /** agentd runs with the plug-in on. */
  private active = false;
  /** agentd's live session is on. */
  private on = false;
  private helperUp = false;
  private frameSide: number | null = null;
  private sample: AttentionSample | null = null;
  private target: Target | null = null;
  /** Bumped whenever the stream is started, stopped or lost, so an older start's answer is dropped. */
  private generation = 0;
  /** The target's stream may be started once more after a `stream.ended`. */
  private retryLeft = false;
  private latest: Frame | null = null;
  private sending = false;
  private sessionId: string | null = null;
  private seq = 0;
  private owning = false;
  /** Bumped by each read of `/live/state` and each feed `live` event, so an answer a newer state overtook is dropped. */
  private states = 0;
  private unsubscribe: (() => void) | null = null;
  private loggedRefusal: string | null = null;
  /** The status of the last failed `/live/frame`, null after one that answered. */
  private loggedFrame: number | null = null;

  constructor(ports: LiveStreamPorts) {
    this.ports = ports;
  }

  /** agentd runs (true) or stopped (false); the stream works only while the plug-in is on too. */
  agentd(running: boolean): void {
    const active = running && this.ports.enabled();
    if (active === this.active) return;
    this.active = active;
    if (active) {
      this.unsubscribe = this.ports.feed((e) => this.feed(e), () => { void this.readState(); });
      void this.readState();
      return;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.states += 1;
    this.on = false;
    this.sessionId = null;
    this.sample = null;
    this.sync();
  }

  /** The helper said hello (true) or went (false); a new helper runs no stream, and one that went took its stream along. */
  helper(running: boolean): void {
    this.helperUp = running;
    this.forget();
    if (this.active) this.sync();
  }

  /** Each AttentionSampler sample (`onSample`). */
  sampled(sample: AttentionSample): void {
    if (!this.active) return;
    this.sample = sample;
    this.sync();
  }

  /** A helper event; `stream.frame` and `stream.ended` are read. */
  event(name: string, data: Record<string, unknown>): void {
    if (name === 'stream.frame') this.frame(data);
    else if (name === 'stream.ended') this.ended(data);
  }

  /** For the attention sampler's `ownCaptureRecent`: our stream runs or just ended. */
  ownCaptureRecent(): boolean {
    return this.own.recent(this.ports.now());
  }

  stop(): void {
    this.agentd(false);
  }

  private feed(e: { event: string; data: string }): void {
    if (e.event !== 'live') return;
    this.states += 1;
    let state: unknown;
    try {
      state = JSON.parse(e.data);
    } catch {
      return;
    }
    if (typeof state === 'object' && state !== null) this.state(state as Record<string, unknown>);
  }

  private async readState(): Promise<void> {
    const states = ++this.states;
    const r = await this.call('GET', '/live/state');
    if (!this.active || states !== this.states || r.status !== 200 || r.body === null) return;
    this.state(r.body);
  }

  /** `/live/state`'s answer or a feed `live` event's data. */
  private state(s: Record<string, unknown>): void {
    const id = s.on === true && typeof s.session_id === 'string' ? s.session_id : null;
    if (this.sessionId !== id && this.target !== null) this.stopStream();
    this.sessionId = id;
    const on = id !== null;
    if (typeof s.frame_side === 'number') this.frameSide = s.frame_side;
    if (on !== this.on) {
      this.on = on;
      this.loggedRefusal = null;
      this.ports.log(on ? 'LIVE session on' : `LIVE session off ended=${typeof s.ended === 'string' ? s.ended : 'none'}`);
    }
    this.sync();
  }

  /** Aims the stream at the front window readGate allows, or stops it. `retry`: the start after a `stream.ended`. */
  private sync(retry = false): void {
    const want = this.active && this.on && this.helperUp ? this.front() : null;
    const t = this.target;
    if (want === null) {
      if (t !== null) this.stopStream();
      return;
    }
    if (t !== null && t.pid === want.pid && t.windowId === want.windowId) return;
    if (!retry) this.retryLeft = true;
    void this.startStream(want);
  }

  /** The front window when readGate lets it be streamed; a refusal is logged once per window and reason. */
  private front(): { pid: number; windowId: number } | null {
    const s = this.sample, front = s?.front ?? null;
    if (s === null) return null;
    const refusal = front === null || front.pid === null || front.windowId === null ? 'no_window'
      : readGate({ window: front, incognito: s.frontIncognito, secureInput: s.secureInput }, { purpose: 'live',
        rules: this.ports.blacklist(), ownPids: this.ports.ownPids(), screenOff: s.locked || s.asleep, paused: this.ports.paused(),
        // A picture has no text to redact.
        redact: false }).refusal;
    const key = refusal === null ? null : `${front?.windowId ?? 0}:${refusal}`;
    if (key !== this.loggedRefusal) {
      this.loggedRefusal = key;
      if (refusal !== null) this.ports.log(`LIVE not_streamed window=${front?.windowId ?? 0} reason=${refusal}`);
    }
    return refusal === null ? { pid: front!.pid!, windowId: front!.windowId! } : null;
  }

  private async startStream(want: { pid: number; windowId: number }): Promise<void> {
    const generation = ++this.generation;
    const target: Target = { ...want, stopped: false };
    this.dropFrames();
    this.target = target;
    // The system shows our capture as recording from its start.
    this.holdCapture(true);
    const r = await this.ports.helper.request('stream.start', {
      pid: want.pid, window_id: want.windowId, ...(this.frameSide !== null && { max_side: this.frameSide }),
    });
    if (generation !== this.generation) return;
    if (r.ok) {
      this.ports.log(`LIVE stream window=${want.windowId} replaced=${r.result.replaced === true}`);
      return;
    }
    this.ports.log(`LIVE stream.start failed window=${want.windowId} code=${r.error.code}`);
    target.stopped = true;
    this.dropFrames(r.error.code === 'permission_denied' ? 'permission_denied' : 'capture_failed');
    this.holdCapture(false);
    // A failed move can leave the last window's stream running.
    void this.ports.helper.request('stream.stop', {});
  }

  private stopStream(): void {
    const t = this.target;
    this.forget();
    if (t === null) return;
    this.ports.log(`LIVE stream stopped window=${t.windowId}`);
    void this.ports.helper.request('stream.stop', {});
  }

  /** No stream runs from here on. */
  private forget(): void {
    this.generation += 1;
    this.dropFrames();
    this.target = null;
    this.holdCapture(false);
  }

  private dropFrames(error?: 'permission_denied' | 'capture_failed'): void {
    this.latest = null;
    this.sending = false;
    if (this.target && this.active && this.sessionId) {
      // Overtake an outstanding frame POST. agentd rejects frames below this sequence.
      void this.call('POST', '/live/invalidate', { session_id: this.sessionId, seq: ++this.seq, ...(error && { error }) });
    }
  }

  private holdCapture(on: boolean): void {
    if (on === this.owning) return;
    this.owning = on;
    this.own.note(on ? 1 : -1, this.ports.now());
  }

  private frame(data: Record<string, unknown>): void {
    const t = this.target;
    // The first frames can come before stream.start's answer.
    if (!this.active || !this.on || t === null || t.stopped) return;
    const frame = streamFrame(data);
    if (frame === null || frame.windowId !== t.windowId) return;
    this.latest = frame;
    if (!this.sending) void this.send(t);
  }

  /** One in-flight request per source. A slow transport never queues intermediate images. */
  private async send(target: Target): Promise<void> {
    const frame = this.latest;
    if (!frame || this.target !== target || !this.sessionId || target.stopped) return;
    const permitted = this.front();
    if (permitted?.pid !== target.pid || permitted.windowId !== target.windowId) {
      this.sync();
      return;
    }
    this.latest = null;
    this.sending = true;
    const r = await this.call('POST', '/live/frame', {
      session_id: this.sessionId, pid: target.pid, seq: ++this.seq, jpeg_base64: frame.jpeg,
      width: frame.width, height: frame.height, window_id: frame.windowId,
      window: frame.bounds, captured_at: frame.capturedAt, change_ratio: frame.changeRatio,
    });
    if (target !== this.target || target.stopped) return;
    this.sending = false;
    const failed = r.status === 200 ? null : r.status;
    if (failed !== this.loggedFrame) {
      this.loggedFrame = failed;
      if (failed !== null) this.ports.log(`LIVE frame failed status=${failed}`);
    }
    if (this.latest) void this.send(target);
  }

  private ended(data: Record<string, unknown>): void {
    const t = this.target;
    if (t === null || t.stopped || data.window_id !== t.windowId) return;
    this.generation += 1;
    t.stopped = true;
    this.dropFrames(!this.retryLeft && data.reason !== 'window_gone' ? 'capture_failed' : undefined);
    this.holdCapture(false);
    this.ports.log(`LIVE stream ended window=${t.windowId} reason=${String(data.reason)}`);
    if (!this.retryLeft) return;
    // Once, on the window in front now; a target left failed waits for the front window to change.
    this.retryLeft = false;
    this.target = null;
    this.sync(true);
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply> {
    try {
      return await this.ports.agentd.json(method, path, body);
    } catch {
      return { status: 0, body: null };
    }
  }
}
