// Shared `ax.watch` multiplexer so ActivityRecorder and ContextCapturer reuse a single helper AXObserver per PID.
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';

interface AxWatchSubscriber {
  pid: number | null;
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
  private watchedKey: string | null = null;
  /** undefined: not known since the helper went, whose next run may get the last watch back from the supervisor. */
  private watchedPid: number | null | undefined = null;
  private lastAnswer: HelperAnswer<'ax.watch'> | null = null;
  private pending: Promise<HelperAnswer<'ax.watch'>> | null = null;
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
    if (sub === null || sub.pid === null) this.subscribers.delete(id);
    else this.subscribers.set(id, sub);
    return this.sync();
  }

  /** AttentionSampler's: agentd's intake is paused or not yet known. While true no watch is installed, and the next set() stops the one there is. Ending it
   *  installs nothing until a subscriber's next set(). */
  pause(paused: boolean): void {
    if (paused && !this.paused) this.pauseCount += 1;
    this.paused = paused;
  }

  helper(running: boolean): void {
    if (!running) {
      this.watchedKey = null;
      this.watchedPid = undefined;
      this.lastAnswer = null;
    }
  }

  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'ax.notification') return;
    if (data.watch_id !== undefined && data.watch_id !== WATCH_ID) return;
    for (const sub of this.subscribers.values()) {
      if (sub.pid !== null && sub.pid === data.pid) sub.onNotification(data);
    }
  }

  private async sync(): Promise<HelperAnswer<'ax.watch'> | null> {
    const active = [...this.subscribers.values()].filter((s) => s.pid !== null);
    if (active.length === 0 || this.paused) {
      if (this.watchedPid === null) return null;
      this.watchedPid = null;
      this.watchedKey = null;
      this.lastAnswer = null;
      return this.helperRef.request('ax.watch', { watch_id: WATCH_ID, pid: null, notifications: [] });
    }
    const pid = this.subscribers.get('attention')?.pid ?? active[0]!.pid!;
    const samePid = active.filter((s) => s.pid === pid);
    const notifications = [...new Set(samePid.flatMap((s) => s.notifications))].sort();
    const readSelected = samePid.some((s) => s.readSelectedText === true);
    const readValue = samePid.some((s) => s.readValue === true);
    const manual = samePid.some((s) => s.manualAccessibility === true);
    const key = `${pid}:${notifications.join(',')}:${readSelected ? 1 : 0}:${readValue ? 1 : 0}:${manual ? 1 : 0}`;
    if (key === this.watchedKey) {
      if (this.pending !== null) return this.pending;
      return this.lastAnswer;
    }
    this.watchedPid = pid;
    this.watchedKey = key;
    const params: Record<string, unknown> = {
      watch_id: WATCH_ID,
      pid,
      notifications,
      ...(readSelected && { read_selected_text: true }),
      ...(readValue && { read_value: true }),
      ...(manual && { manual_accessibility: true }),
    };
    const req = this.helperRef.request('ax.watch', params);
    this.pending = req;
    try {
      const answer = await req;
      // A refusal is not kept, so the next set() asks again.
      if (this.watchedKey === key) {
        if (answer.ok) this.lastAnswer = answer;
        else this.watchedKey = null;
      }
      return answer;
    } finally {
      if (this.pending === req) this.pending = null;
    }
  }
}
