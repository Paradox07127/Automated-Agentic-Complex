// agentd's `/state` `observation` (免打扰 and its end), read when agentd is ready and as her wheel opens, and kept by the `/feed`
// `observation_state` event, for `desktop.onState`.
import type { AgentdApi } from '../../common/c6.ts';
import { observationState, type ObservationState } from '../../common/desktop-action.ts';
import { parseJson } from '../../common/json.ts';
import type { StreamEvent } from '../../common/page.ts';

interface ObservationPorts {
  request: AgentdApi['json'];
  /** 免打扰 is on, which turns agentd's screen intake off. */
  paused(): void;
  changed(): void;
}

export class ObservationControl {
  state: ObservationState = { quiet: false, quietUntil: null };
  private readonly ports: ObservationPorts;
  /** +1 at each read sent and each state kept: a read answers only while it is the newest. */
  private turn = 0;

  constructor(ports: ObservationPorts) {
    this.ports = ports;
  }

  /** Leaves the state as it was when agentd does not answer, or when a newer read or event came meanwhile. */
  async load(): Promise<void> {
    const mine = ++this.turn;
    const reply = await this.ports.request('GET', '/state').catch(() => null);
    const s = reply?.status === 200 ? observationState(reply.body) : null;
    if (s && mine === this.turn) this.take(s);
  }

  /** A `/feed` event: an `observation_state` is taken over any read still out. */
  receive(e: StreamEvent): void {
    if (e.event === 'gap' || e.event === 'reset') return void this.load();
    if (e.event !== 'observation_state') return;
    const s = observationState({ observation: parseJson(e.data) });
    if (s) this.take(s);
  }

  private take(s: ObservationState): void {
    this.turn += 1;
    const before = this.state;
    this.state = s;
    if (JSON.stringify(s) !== JSON.stringify(before)) this.ports.changed();
    if (s.quiet) this.ports.paused();
  }
}
