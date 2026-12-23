// One live follow over agentd's GET /mocap/live/stream: a picture goes out each time agentd asks for the next, so none waits
// in a queue, and each pose goes to her as it comes.
import type { Part } from '../../common/capture.ts';
import { isObject, parseJson } from '../../common/json.ts';
import type { LivePosePayload } from '../renderer/link.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

interface Picture {
  jpeg: Uint8Array;
  /** Seconds since the picture before. */
  dt: number;
  /** When it was taken, in ms since the epoch. */
  at: number;
}

interface Ports {
  socket: WebSocket;
  /** The next picture, or only that part of it. */
  frame(part: Part): Promise<Picture>;
  deliver(pose: LivePosePayload): boolean;
  /** The follow ended, whoever ended it; called once. */
  ended(): void;
}

export type Followed = { ok: true; picture: Picture; body: Record<string, unknown>; pose: LivePosePayload | null; delivered: boolean; latencyMs: number }
  | { ok: false; reason: string };

/** How long agentd may send nothing after each message: the agentd client's idle timeout for a request. */
export const FOLLOW_IDLE_MS = 60_000;
/** How long agentd may take to its first message: it sends nothing until the mocap service has started (Server.READY_S in
 * agent/agentd/mocap/installed.py) and answered the first picture (ANALYZE_TIMEOUT in agent/agentd/mocap/service.py), plus a
 * margin; a first follow compiles the models and takes most of that. */
export const FOLLOW_FIRST_MS = (60 + 120) * 1000 + 10_000;

export class LiveFollow {
  private readonly p: Ports;
  private options: string;
  private readonly sent: Picture[] = [];
  /** The newest result no `next` has taken. */
  private result: Followed | null = null;
  private ended: Followed | null = null;
  private waiting: ((result: Followed) => void)[] = [];
  private idle?: ReturnType<typeof setTimeout>;

  /** `options`: agentd's include_hands, include_face and anime_style. */
  constructor(p: Ports, options: Record<string, boolean>) {
    this.p = p;
    this.options = JSON.stringify(options);
    this.quiet(FOLLOW_FIRST_MS);
    p.socket.addEventListener('open', () => {
      p.socket.send(this.options);
      void this.picture([0, 0, 1, 1]);
    });
    p.socket.addEventListener('message', (e) => this.message(asObject(parseJson(String(e.data)))));
    // A refused or lost connection; agentd's own reason came as a message before.
    p.socket.addEventListener('close', () => this.end('offline'));
  }

  set(options: Record<string, boolean>): void {
    const text = JSON.stringify(options);
    if (text === this.options) return;
    this.options = text;
    if (this.p.socket.readyState === WebSocket.OPEN) this.p.socket.send(text);
  }

  /** The newest result not given yet, else the next one; how the follow ended once it has. */
  next(): Promise<Followed> {
    const ready = this.result ?? this.ended;
    this.result = null;
    return ready ? Promise.resolve(ready) : new Promise((resolve) => this.waiting.push(resolve));
  }

  /** No pose reaches her after this. */
  end(reason: string): void {
    if (this.ended) return;
    clearTimeout(this.idle);
    this.ended = { ok: false, reason };
    this.result = null;
    this.p.socket.close();
    this.p.ended();
    this.give(this.ended);
  }

  /** Counts the idle time from now; the count alone keeps no process running. */
  private quiet(ms = FOLLOW_IDLE_MS): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end('timeout'), ms);
    this.idle.unref();
  }

  private give(result: Followed): void {
    if (this.waiting.length === 0) this.result = result;
    for (const resolve of this.waiting.splice(0)) resolve(result);
  }

  private async picture(part: Part): Promise<void> {
    let picture: Picture;
    for (;;) {
      try {
        picture = await this.p.frame(part);
        break;
      } catch (error) {
        // Our windows or her figure kept moving over the picture: the next one is read instead.
        if (error instanceof Error && error.message === 'motion_unsettled' && !this.ended) continue;
        return this.end('capture_unavailable');
      }
    }
    if (this.ended) return;
    this.sent.push(picture);
    // agentd's retargeting steps 1/60 to 0.25 s; the page reads its rate from the real interval.
    const dt = Math.min(.25, Math.max(1 / 60, picture.dt));
    this.p.socket.send(Buffer.concat([new Uint8Array(new Float64Array([dt, ...part]).buffer), picture.jpeg]));
  }

  private message(body: Record<string, unknown> | null): void {
    if (this.ended || !body) return;
    this.quiet();
    if (typeof body.error === 'string') return this.end(body.error);
    if (Array.isArray(body.next)) return void this.picture(body.next as Part);
    const picture = this.sent.shift();
    if (!picture) return;
    const pose = isObject(body.pose) ? body.pose as unknown as LivePosePayload : null;
    const delivered = pose !== null && this.p.deliver(pose);
    this.give({ ok: true, picture, body, pose, delivered, latencyMs: Date.now() - picture.at });
  }
}
