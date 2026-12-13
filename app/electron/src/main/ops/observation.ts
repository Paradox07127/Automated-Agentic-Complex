// The observation state: agentd's
// `GET /state` `observation`, read when agentd is ready, as her wheel opens and after each change, for `desktop.onState`'s
// `quietUntil` and `meeting`. The pages set quiet and meeting, and the settings page the pause and the blacklist, through
// `agentd.request`; her wheel's pause comes here, as agentd keeps that route from the desktop panels.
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
}

const parse = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

export class ObservationControl {
  readonly state: ObservationState = { pausedUntil: null, meeting: false, off: false, quietUntil: null };
  private readonly ports: ObservationPorts;

  constructor(ports: ObservationPorts) {
    this.ports = ports;
  }

  /** `desktop.onState`'s `quietUntil`. */
  quietUntil(): number | null {
    return activeQuietUntil(this.state, this.ports.now());
  }

  /** Leaves the state as it was when agentd does not answer. */
  async load(): Promise<void> {
    let reply: { status: number; body: string };
    try {
      reply = await this.ports.request('GET', '/state');
    } catch {
      return;
    }
    const s = reply.status === 200 ? observationState(parse(reply.body)) : null;
    if (!s) return;
    Object.assign(this.state, s);
    if (s.meeting || (s.pausedUntil !== null && s.pausedUntil > this.ports.now())) this.ports.paused?.();
  }

  /** `until` in epoch seconds, null to end quiet. agentd changes meeting and pause
   *  with it, so `/state` is read again. */
  async setQuiet(until: number | null): Promise<void> {
    const reply = await this.ports.request('PUT', '/observation/quiet', { until });
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('failed', `HTTP ${reply.status}`);
    const o = parse(reply.body);
    if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new BridgeFailure('failed', i18n.t('appMain:observation.notObject'));
    this.state.quietUntil = parseWall((o as Record<string, unknown>).quiet_until);
    await this.load();
  }

  /** Pauses observation for `minutes`, then reads `/state` again. */
  async pause(minutes: number): Promise<void> {
    const reply = await this.ports.request('PUT', '/observation/paused', { minutes });
    if (reply.status < 200 || reply.status >= 300) throw new BridgeFailure('failed', `HTTP ${reply.status}`);
    await this.load();
  }
}
