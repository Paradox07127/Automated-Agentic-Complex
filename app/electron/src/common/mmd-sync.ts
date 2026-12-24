// The shared MMD library's bake into the current character.
import { MMD_SYNC_IDLE, type MmdSyncState } from '../../../../protocol/ui-bridge/motion.mts';
import { resultLine } from './character.ts';
import { type ImportProgress, moves } from './import-state.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

/** The result line of `motion_tool.py mmd-sync`. */
export interface MmdSyncResult {
  character: string;
  version: string;
  baked: string[];
  /** Dances whose music alone was swapped for the library's. */
  music: string[];
  removed: string[];
  failed: { id: string; reason: string; detail: string }[];
}

export function mmdSyncArgs(library: string, character: string): string[] {
  return ['mmd-sync', '--library', library, '--character', character];
}

export const mmdSyncResult = (line: string): MmdSyncResult => resultLine(line) as unknown as MmdSyncResult;

interface MmdSyncPorts {
  /** `mmd-sync` for a character with its progress lines; null once `signal` stopped it. Throws the tool's failure. */
  run(character: string, progress: (p: ImportProgress) => void, signal: AbortSignal): Promise<MmdSyncResult | null>;
  /** Restarts the renderer once she is idle and waits until it is back; at once and without it when `signal` ends the wait. */
  reload(signal: AbortSignal): Promise<void>;
  /** The switch's current character. */
  current(): string | null;
  /** Gets every state. */
  send(state: MmdSyncState): void;
  log(line: string): void;
}

/** Keeps the shared MMD library baked into the current character: each new current character cancels the running sync and
 *  starts its own. A sync leaves switching free. */
export class MmdSync {
  private current: MmdSyncState = MMD_SYNC_IDLE;
  private readonly ports: MmdSyncPorts;
  private task: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  /** The character the last sync was started for. */
  private followed: string | null = null;
  private paused = false;
  /** Her package was replaced while paused. */
  private stale = false;
  /** The character with a bake the renderer has not loaded. */
  private unloaded: string | null = null;

  constructor(ports: MmdSyncPorts) {
    this.ports = ports;
  }

  get state(): MmdSyncState {
    return this.current;
  }

  private set(state: MmdSyncState): void {
    this.current = state;
    this.ports.send(state);
  }

  /** The switch's current character, on every change of its view; the returned promise ends with the sync it started. */
  follow(current: string | null): Promise<void> {
    if (this.paused || current === null || current === this.followed) return this.task;
    this.followed = current;
    // A switch loads the package as it is now.
    if (this.unloaded !== current) this.unloaded = null;
    const previous = this.task;
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    this.task = (async () => {
      // The cancelled tool keeps the library lock until it has exited.
      await previous;
      if (abort.signal.aborted) return;
      this.set({ running: true, character: current, total: 0, done: 0, failed: 0, stage: null, fraction: 0 });
      let failed = 0;
      try {
        const result = await this.ports.run(current, (p) => {
          const s = this.current;
          if (abort.signal.aborted || (!moves(p, s.stage, s.fraction) && (p.total ?? s.total) === s.total)) return;
          this.set({ running: true, character: current, total: p.total ?? s.total, done: p.done ?? s.done, failed: 0, stage: p.stage,
            fraction: p.fraction });
        }, abort.signal);
        if (result === null) return;
        failed = result.failed.length;
        const shown = this.ports.current() === current;
        if (shown && result.baked.length + result.music.length + result.removed.length > 0) this.unloaded = current;
        if (shown && this.unloaded !== null) {
          await this.ports.reload(abort.signal);
          if (!abort.signal.aborted) this.unloaded = null;
        }
      } catch (e) {
        this.ports.log(`mmd-sync ${current} failed: ${errorText(e)}`);
      }
      if (abort.signal.aborted) return;
      this.abort = null;
      const s = this.current;
      this.set({ running: false, character: null, total: s.total, done: s.done, failed, stage: null, fraction: s.fraction });
    })();
    return this.task;
  }

  /** New packages in place of those of `ids`: the followed one's has none of her dances. */
  replaced(ids: readonly string[]): void {
    if (this.followed === null || !ids.includes(this.followed)) return;
    if (this.paused) {
      this.stale = true;
      return;
    }
    this.followed = null;
    void this.follow(this.ports.current());
  }

  /** 舞蹈 turned off: stops the running sync, idle once its tool has exited; the next follow starts again. */
  cancel(): void {
    this.followed = null;
    void this.stop();
  }

  private async stop(): Promise<void> {
    this.abort?.abort();
    const task = this.task;
    await task;
    if (this.task === task && this.current.running) this.set({ ...this.current, running: false, character: null, stage: null });
  }

  /** The user's `body` with no sync running: a running one is stopped first and starts again after `body`, for the current
   *  character then. The caller holds the switch, so one `body` runs at a time. */
  async without<T>(body: () => Promise<T>): Promise<T> {
    const stopped = this.abort !== null;
    this.paused = true;
    this.stale = false;
    try {
      await this.stop();
      return await body();
    } finally {
      this.paused = false;
      // Null: 舞蹈 is off.
      if (this.followed !== null) {
        if (stopped || this.stale) this.followed = null;
        void this.follow(this.ports.current());
      }
    }
  }
}
