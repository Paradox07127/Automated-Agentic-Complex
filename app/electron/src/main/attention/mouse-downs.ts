// Global button changes from the helper. Preserve the original screen point through delayed delivery.
import type { Point } from '../../common/placement.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';

interface MouseDownPorts {
  /** `watcher`: HelperSupervisor.request's, whose `input.watch` stays on while another watcher wants it. */
  helper: HelperPort;
  /** Convert a helper screen point to C3 global points. */
  fromHelper(point: Point): Point;
  /** Seconds on the OS clock that stamps mouse_down before it crosses the helper link. */
  inputTime(): number;
  log(line: string): void;
}

export class MouseDowns {
  private readonly ports: MouseDownPorts;
  private readonly listeners = new Set<{ since: number; press(at: Point): void }>();
  /** `input.watch` answered; after a restart the supervisor asks for it again. */
  private watched = false;
  private wanted = true;
  private running = false;
  private requestPending = false;
  private generation = 0;
  private failed: string | null = null;
  private readonly down = new Map<number, Point>();

  constructor(ports: MouseDownPorts) {
    this.ports = ports;
  }

  /** A second button cannot steal or finish the drag that started first. */
  get press(): Point | null { return this.down.values().next().value ?? null; }

  get heard(): boolean { return this.listeners.size > 0; }

  helper(running: boolean): void {
    this.running = running;
    if (!running) {
      this.generation += 1;
      this.requestPending = false;
      this.down.clear();
      return;
    }
    this.sync();
  }

  setWanted(wanted: boolean): void {
    if (this.wanted === wanted) return;
    this.wanted = wanted;
    if (!wanted) this.down.clear();
    this.sync();
  }

  private sync(): void {
    if (!this.running || this.requestPending || this.watched === this.wanted) return;
    const enabled = this.wanted, generation = this.generation;
    this.requestPending = true;
    void this.ports.helper.request('input.watch', { enabled }, undefined, 'mouse').then((r) => {
      if (generation !== this.generation) return;
      this.requestPending = false;
      if (r.ok) {
        this.watched = enabled;
        this.failed = null;
      } else {
        if (this.failed !== r.error.code) this.ports.log(`MOUSE input.watch failed code=${r.error.code}`);
        this.failed = r.error.code;
      }
      if (enabled !== this.wanted) this.sync();
    });
  }

  /** A helper event; only `input.activity`'s `mouse_down` and `mouse_up` are read. */
  event(name: string, data: Record<string, unknown>): void {
    if (!this.wanted || name !== 'input.activity') return;
    const { kind, button, x, y } = data;
    if (typeof button !== 'number') return;
    if (kind === 'mouse_up') this.down.delete(button);
    if (kind !== 'mouse_down' || typeof data.at !== 'number' || typeof x !== 'number' || typeof y !== 'number') return;
    const at = this.ports.fromHelper({ x, y });
    this.down.set(button, at);
    // A window can already have opened on this same press. Only observers present when it
    // happened can act on it, even if delivery was delayed or a callback opens another panel.
    for (const entry of [...this.listeners]) {
      if (data.at > entry.since && this.listeners.has(entry)) entry.press(at);
    }
  }

  on(press: (at: Point) => void): () => void {
    const entry = { since: this.ports.inputTime(), press };
    this.listeners.add(entry);
    return () => { this.listeners.delete(entry); };
  }
}
