// 一起看: the windows the user can pick for her to look at with them and, while agentd has one, whether it still shows. Takes no picture.
import type { WatchState, WatchWindow } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { C12Window } from '../../common/ops.generated.ts';
import type { AttentionSample, BlacklistRules } from '../../common/attention.ts';
import { captureBlockReason } from '../../common/capture-rules.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { type AgentdReply, decodeWindows, windowNow } from '../../common/screen-context.ts';

interface WatchPorts {
  helper: HelperPort;
  blacklist(): BlacklistRules;
  ownPids(): readonly number[];
  /** The last attention beat's front window. */
  front(): AttentionSample['front'];
  alive(pid: number): boolean;
  /** Status 0 when agentd could not be reached. */
  agentd(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply>;
  /** Milliseconds. */
  now(): number;
  after(ms: number, fn: () => void): () => void;
  changed(): void;
}

const LOOK_MS = 1000;
/** How long its program has another window in front instead before the picked one counts as closed. */
const CLOSED_MS = 5000;
/** No side of a window to look at is shorter. */
const MIN_SIDE = 80;
/** An ordinary window's, and that of one macOS keeps on top, as a small player. */
const LAYERS: readonly number[] = [0, 3];
const NONE: WatchState = { watch: null, ended: null };

export class CompanionWatch {
  state = NONE;
  private readonly ports: WatchPorts;
  private on = false;
  /** +1 at each read of agentd's state and at each state taken: a read answers only while it is the newest. */
  private turn = 0;
  private cancel: (() => void) | null = null;
  private told: string | null = null;
  private closedSince: number | null = null;

  constructor(ports: WatchPorts) {
    this.ports = ports;
  }

  /** agentd runs with the plug-in. */
  agentd(on: boolean): void {
    this.on = on;
    if (on) void this.load();
    else this.take(NONE);
  }

  /** Every `/feed` event. */
  receive(e: StreamEvent): void {
    if (this.on && ['watch_state', 'gap', 'reset'].includes(e.event)) void this.load();
  }

  /** What the user can pick, front to back; null when the windows could not be read. */
  async windows(): Promise<WatchWindow[] | null> {
    const listed = await this.list();
    return listed && decodeWindows({ windows: listed.filter((w) => LAYERS.includes(w.layer ?? 0)) }).flatMap((w) => this.pickable(w)
      ? [{ window_id: w.windowId, pid: w.pid, app: w.appName!, bundle_id: w.appId!, title: w.title }] : []);
  }

  private async load(): Promise<void> {
    const mine = ++this.turn;
    const reply = await this.ports.agentd('GET', '/watch/state');
    if (mine === this.turn && reply.status === 200) this.take(reply.body as unknown as WatchState);
  }

  private take(state: WatchState): void {
    this.turn++;
    const before = this.state;
    this.state = state;
    if (state.watch?.id !== before.watch?.id) {
      this.cancel?.();
      this.cancel = this.told = this.closedSince = null;
      if (state.watch) void this.look(state.watch.id, state.watch.window);
    }
    if (JSON.stringify(state) !== JSON.stringify(before)) this.ports.changed();
  }

  private async look(id: string, window: WatchWindow): Promise<void> {
    const found = await this.find(window);
    if (this.state.watch?.id !== id) return;
    if (found !== this.told) {
      const reply = await this.ports.agentd('POST', '/watch/seen', { id, state: found });
      if (this.state.watch?.id !== id) return;
      if (reply.status === 200) {
        this.told = found;
        this.take(reply.body as unknown as WatchState);
      }
    }
    if (this.state.watch?.id === id) this.cancel = this.ports.after(LOOK_MS, () => void this.look(id, window));
  }

  /** agentd's word for where `window` is. The list lacks a minimized window and one on another Space, which may come back. */
  private async find(window: WatchWindow): Promise<'front' | 'shown' | 'away' | 'gone'> {
    if (!this.ports.alive(window.pid)) return 'gone';
    const listed = await this.list();
    if (listed === null) return 'away';
    const front = this.ports.front();
    const w = decodeWindows({ windows: listed }).find((x) => x.windowId === window.window_id && x.pid === window.pid);
    if (w === undefined && front?.pid === window.pid && front.windowId !== window.window_id && listed.some((x) => x.window_id === front.windowId)) {
      this.closedSince ??= this.ports.now();
      return this.ports.now() - this.closedSince >= CLOSED_MS ? 'gone' : 'away';
    }
    this.closedSince = null;
    if (w === undefined || !this.pickable(w)) return 'away';
    return front?.windowId === w.windowId ? 'front' : 'shown';
  }

  private async list(): Promise<C12Window[] | null> {
    const r = await this.ports.helper.request('windows.list', { include_titles: true });
    return r.ok ? r.result.windows.filter((w) => w.alpha !== 0 && w.bounds.width >= MIN_SIDE && w.bounds.height >= MIN_SIDE) : null;
  }

  /** Of a known program, not ours, not one the user excluded, and not a browser's, whose page changes unseen. */
  private pickable(w: ReturnType<typeof decodeWindows>[number]): boolean {
    return w.appName !== null && w.appId !== null
      && captureBlockReason(windowNow([w], w.windowId, null, false)!.window, this.ports.blacklist(), this.ports.ownPids()) === null;
  }
}
