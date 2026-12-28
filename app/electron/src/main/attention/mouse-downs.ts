// The user's mouse presses anywhere: the helper's `input.watch` sends an `input.activity` of kind `mouse_down` for each press, which carries no position, so the pointer is read
// when it arrives. It reads presses of every button, and a `mouse_up` for each release.
import type { Point } from '../../common/placement.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';

interface MouseDownPorts {
  /** `watcher`: HelperSupervisor.request's, whose `input.watch` stays on while another watcher wants it. */
  helper: HelperPort;
  /** The pointer in C3 global points. */
  cursor(): Point;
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
  private down: Point | null = null;

  constructor(ports: MouseDownPorts) {
    this.ports = ports;
  }

  /** Pointer sampled for the current press, cleared on release or disconnect. */
  get press(): Point | null { return this.down; }

  helper(running: boolean): void {
    this.running = running;
    if (!running) {
      this.generation += 1;
      this.requestPending = false;
      this.down = null;
      return;
    }
    this.sync();
  }

  setWanted(wanted: boolean): void {
    if (this.wanted === wanted) return;
    this.wanted = wanted;
    if (!wanted) this.down = null;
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
    if (data.kind === 'mouse_up') this.down = null;
    if (data.kind !== 'mouse_down' || typeof data.at !== 'number') return;
    const at = this.down = this.ports.cursor();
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
