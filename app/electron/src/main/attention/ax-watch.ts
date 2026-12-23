// Shared `ax.watch` multiplexer so ActivityRecorder and ContextCapturer reuse a single helper AXObserver per PID.
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';

interface AxWatchSubscriber {
  pid: number;
  notifications: readonly string[];
  readSelectedText?: boolean;
  readValue?: boolean;
  manualAccessibility?: boolean;
  onNotification(data: Record<string, unknown>): void;
}

const WATCH_ID = 'shared';

export class AxWatchMux {
  private readonly helperRef: HelperPort;
  private readonly subscribers = new Map<string, AxWatchSubscriber>();
  /** The params asked for last; null when none are in effect. */
  private watchedKey: string | null = null;
  /** The helper may have a watch: one was asked for, or the helper restarted and the supervisor may give the last one back. */
  private watching = false;
  private answer: Promise<HelperAnswer<'ax.watch'>> | null = null;
  private paused = false;
  private pauseCount = 0;

  constructor(helper: HelperPort) {
    this.helperRef = helper;
  }

  /** The pauses begun so far, so a subscriber learns of one that began and ended while it was not looking. */
  get pauses(): number {
    return this.pauseCount;
  }

  async set(id: string, sub: AxWatchSubscriber | null): Promise<HelperAnswer<'ax.watch'> | null> {
    if (sub === null) this.subscribers.delete(id);
    else this.subscribers.set(id, sub);
    return this.sync();
  }

  /** While true no watch is installed, and the next set() stops the one there is; ending it installs nothing until a next set(). */
  pause(paused: boolean): void {
    if (paused && !this.paused) this.pauseCount += 1;
    this.paused = paused;
  }

  helper(running: boolean): void {
    if (running) return;
    this.watchedKey = null;
    this.watching = true;
  }

  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'ax.notification') return;
    for (const sub of this.subscribers.values()) {
      if (sub.pid === data.pid) sub.onNotification(data);
    }
  }

  private async sync(): Promise<HelperAnswer<'ax.watch'> | null> {
    const active = [...this.subscribers.values()];
    if (active.length === 0 || this.paused) {
      if (!this.watching) return null;
      this.watching = false;
      this.watchedKey = null;
      return this.helperRef.request('ax.watch', { watch_id: WATCH_ID, pid: null, notifications: [] });
    }
    const pid = this.subscribers.get('attention')?.pid ?? active[0]!.pid;
    const samePid = active.filter((s) => s.pid === pid);
    const params = {
      watch_id: WATCH_ID,
      pid,
      notifications: [...new Set(samePid.flatMap((s) => s.notifications))].sort(),
      ...(samePid.some((s) => s.readSelectedText) && { read_selected_text: true }),
      ...(samePid.some((s) => s.readValue) && { read_value: true }),
      ...(samePid.some((s) => s.manualAccessibility) && { manual_accessibility: true }),
    };
    const key = JSON.stringify(params);
    if (key === this.watchedKey) return this.answer;
    this.watchedKey = key;
    this.watching = true;
    const asked = this.answer = this.helperRef.request('ax.watch', params);
    const answer = await asked;
    // A refusal is not kept, so the next set() asks again.
    if (!answer.ok && this.answer === asked) this.watchedKey = null;
    return answer;
  }
}
