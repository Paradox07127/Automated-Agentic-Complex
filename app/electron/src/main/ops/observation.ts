// The observation state: agentd's
// `GET /state` `observation`, read when agentd is ready, as her wheel opens, after each change and when an end passes, for
// `desktop.onState`'s `quietUntil`, `meeting` and `pausedUntil`. The pages set quiet and meeting, and the settings page the
// pause and the blacklist, through `agentd.request`, whose reply comes here; her wheel's pause and resume come here, as agentd
// keeps that route from the desktop panels.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { activeQuietUntil, observationState, type ObservationState, parseWall } from '../../common/desktop-action.ts';

export interface ObservationPorts {
  request: AgentdApi['text'];
  /** Epoch milliseconds. */
  now(): number;
  /** A read found observation paused or in a meeting, which turns agentd's screen intake off. */
  paused?(): void;
  /** The state changed: a read, a write agentd took, or an end that passed. */
  changed?(): void;
  /** Runs `fn` after `ms`; the function returned cancels it. Absent, an end that passes shows at the next read. */
  after?(ms: number, fn: () => void): () => void;
}

const parse = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null);

export class ObservationControl {
  readonly state: ObservationState = { pausedUntil: null, meeting: false, off: false, quietUntil: null };
  private readonly ports: ObservationPorts;
  /** +1 at each read sent and each write kept: a read answers only while it is the newest. */
  private turn = 0;
  private cancelEnd: (() => void) | undefined;

  constructor(ports: ObservationPorts) {
    this.ports = ports;
  }

  /** `desktop.onState`'s `quietUntil`. */
  quietUntil(): number | null {
    return activeQuietUntil(this.state, this.ports.now());
  }

  /** `desktop.onState`'s `meeting`: quiet holds meeting on until it ends, when agentd gives back the switch as it was, which the
   *  next read says. */
  meeting(): boolean {
    return this.state.meeting && (this.state.quietUntil === null || this.state.quietUntil > this.ports.now());
  }

  /** `desktop.onState`'s `pausedUntil`: null once it has passed. */
  pausedUntil(): number | null {
    const at = this.state.pausedUntil;
    return at !== null && at > this.ports.now() ? at : null;
  }

  /** Leaves the state as it was when agentd does not answer, or when a newer read or write came meanwhile. */
  async load(): Promise<void> {
    const mine = ++this.turn;
    let reply: { status: number; body: string };
    try {
      reply = await this.ports.request('GET', '/state');
    } catch {
      return;
    }
    const s = reply.status === 200 ? observationState(parse(reply.body)) : null;
    if (!s || mine !== this.turn) return;
    this.keep(s);
    if (s.meeting || (s.pausedUntil !== null && s.pausedUntil > this.ports.now())) this.ports.paused?.();
  }

  /** A page's write agentd took (`agentd.request`): the reply's field now, then `/state` read again, as agentd changes meeting
   *  and pause with quiet. */
  async wrote(route: string, body: unknown): Promise<void> {
    const o = record(body);
    if (o !== null) {
      if (route === '/observation/quiet') this.keep({ quietUntil: parseWall(o.quiet_until) });
      else if (route === '/observation/meeting' && typeof o.meeting === 'boolean') this.keep({ meeting: o.meeting });
      else if (route === '/observation/paused') this.keep({ pausedUntil: parseWall(o.paused_until) });
    }
    await this.load();
  }

  /** `until` in epoch seconds, null to end quiet. agentd changes meeting and pause
   *  with it, so `/state` is read again. */
  async setQuiet(until: number | null): Promise<void> {
    const reply = await this.ports.request('PUT', '/observation/quiet', { until });
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('failed', `HTTP ${reply.status}`);
    const o = record(parse(reply.body));
    if (o === null) throw new BridgeFailure('failed', i18n.t('appMain:observation.notObject'));
    this.keep({ quietUntil: parseWall(o.quiet_until) });
    await this.load();
  }

  /** Pauses observation for `minutes`, 0 resumes it, then reads `/state` again; resolves with the end agentd keeps. */
  async pause(minutes: number): Promise<number | null> {
    const reply = await this.ports.request('PUT', '/observation/paused', { minutes });
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('failed', `HTTP ${reply.status}`);
    const o = record(parse(reply.body));
    if (o === null) throw new BridgeFailure('failed', i18n.t('appMain:observation.notObject'));
    const pausedUntil = parseWall(o.paused_until);
    this.keep({ pausedUntil });
    await this.load();
    return pausedUntil;
  }

  /** Resumes observation; fails `unconfirmed` when agentd's reply still holds a pause ahead. */
  async resume(): Promise<void> {
    const until = await this.pause(0);
    if (until !== null && until > this.ports.now()) throw new BridgeFailure('unconfirmed', 'paused_until');
  }

  /** Takes `next` over any read still out, tells `changed` when it changed something, and waits for the next end. */
  private keep(next: Partial<ObservationState>): void {
    this.turn += 1;
    const before = JSON.stringify(this.state);
    Object.assign(this.state, next);
    this.waitForEnd();
    if (JSON.stringify(this.state) !== before) this.ports.changed?.();
  }

  /** At the nearest end of quiet or the pause, what has ended goes out, the next end is waited for, and agentd is read again. */
  private waitForEnd(): void {
    this.cancelEnd?.();
    this.cancelEnd = undefined;
    const now = this.ports.now();
    const ends = [this.state.quietUntil, this.state.pausedUntil].filter((t): t is number => t !== null && t > now);
    if (!this.ports.after || ends.length === 0) return;
    this.cancelEnd = this.ports.after(Math.min(...ends) - now, () => {
      this.cancelEnd = undefined;
      this.ports.changed?.();
      this.waitForEnd();
      void this.load();
    });
  }
}
