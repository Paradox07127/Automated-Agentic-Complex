// agentd's `/state` `observation` (quiet, meeting and her pause), read when agentd is ready, as her wheel opens and when an end
// passes, and kept by the `/feed` `observation_state` event, for `desktop.onState`. Her wheel's pause and resume come here, as agentd
// keeps that route from the desktop panels.
import { BridgeFailure } from '../../common/bridge.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { observationState, type ObservationState, parseWall } from '../../common/desktop-action.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';

interface ObservationPorts {
  request: AgentdApi['json'];
  /** Observation is paused or in a meeting, which turns agentd's screen intake off. */
  paused(): void;
  /** The state changed, or an end passed. */
  changed(): void;
}

/** `t` while it lies ahead. */
const ahead = (t: number | null): number | null => (t !== null && t > Date.now() ? t : null);

export class ObservationControl {
  readonly state: ObservationState = { pausedUntil: null, meeting: false, quietUntil: null };
  private readonly ports: ObservationPorts;
  /** +1 at each read sent and each state kept: a read answers only while it is the newest. */
  private turn = 0;
  private endTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(ports: ObservationPorts) {
    this.ports = ports;
  }

  quietUntil(): number | null {
    return ahead(this.state.quietUntil);
  }

  /** Quiet holds meeting on until it ends, when agentd gives back the switch as it was, which the
   *  next read says. */
  meeting(): boolean {
    return this.state.meeting && (this.state.quietUntil === null || this.quietUntil() !== null);
  }

  pausedUntil(): number | null {
    return ahead(this.state.pausedUntil);
  }

  /** Leaves the state as it was when agentd does not answer, or when a newer read or write came meanwhile. */
  async load(): Promise<void> {
    const mine = ++this.turn;
    const reply = await this.ports.request('GET', '/state').catch(() => null);
    const s = reply?.status === 200 ? observationState(reply.body) : null;
    if (s && mine === this.turn) this.take(s);
  }

  /** A `/feed` event: an `observation_state` is taken over any read still out. */
  receive(e: StreamEvent): void {
    if (e.event !== 'observation_state') return;
    const s = observationState({ observation: parseJson(e.data) });
    if (s) this.take(s);
  }

  /** Pauses observation for `minutes`, 0 resumes it, then reads `/state` again; resolves with the end agentd keeps. */
  async pause(minutes: number): Promise<number | null> {
    const reply = await this.ports.request('PUT', '/observation/paused', { minutes });
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('op_failed', `HTTP ${reply.status}`);
    const pausedUntil = parseWall(reply.body?.paused_until);
    this.keep({ pausedUntil });
    await this.load();
    return pausedUntil;
  }

  /** Resumes observation; fails `unconfirmed` when agentd's reply still holds a pause ahead. */
  async resume(): Promise<void> {
    if (ahead(await this.pause(0)) !== null) throw new BridgeFailure('unconfirmed', 'paused_until');
  }

  private take(s: ObservationState): void {
    this.keep(s);
    if (s.meeting || this.pausedUntil() !== null) this.ports.paused();
  }

  /** Takes `next` over any read still out, tells `changed` when it changed something, and waits for the next end. */
  private keep(next: Partial<ObservationState>): void {
    this.turn += 1;
    const before = JSON.stringify(this.state);
    Object.assign(this.state, next);
    this.waitForEnd();
    if (JSON.stringify(this.state) !== before) this.ports.changed();
  }

  /** At the nearest end of quiet or the pause, `changed` is told, the next end is waited for, and agentd is read again. */
  private waitForEnd(): void {
    clearTimeout(this.endTimer);
    const ends = [this.quietUntil(), this.pausedUntil()].filter((t) => t !== null);
    if (ends.length === 0) return;
    this.endTimer = setTimeout(() => {
      this.ports.changed();
      this.waitForEnd();
      void this.load();
    }, Math.min(...ends) - Date.now());
  }
}
