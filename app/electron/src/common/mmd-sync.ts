// The shared MMD library's bake into the current character: `mmd.syncState`, the `mmd.onSync` events, and the `busy` the imports, renames and removals answer meanwhile.
import { MotionFailureError, resultLine } from './character.ts';
import { i18n } from './i18n.ts';
import { type ImportProgress, moves } from './import-state.ts';
import { errorText } from './error-text.ts';

/** `mmd.syncState`: `character` and `stage` are null while idle; `total`, `done`, `failed` (dances that did not bake) and
 *  `fraction` stay from the last run. */
export interface MmdSyncState {
  running: boolean;
  character: string | null;
  total: number;
  done: number;
  failed: number;
  /** An ImportProgress stage. */
  stage: string | null;
  fraction: number;
}

export const MMD_SYNC_IDLE: MmdSyncState = { running: false, character: null, total: 0, done: 0, failed: 0, stage: null, fraction: 0 };

/** The result line of `motion_tool.py mmd-sync`. */
export interface MmdSyncResult {
  character: string;
  version: string;
  baked: string[];
  renamed: string[];
  /** Dances whose music alone was swapped for the library's. */
  music: string[];
  removed: string[];
  failed: { id: string; reason: string; detail: string }[];
}

/** The sync's arguments after the script. */
export function mmdSyncArgs(library: string, character: string): string[] {
  return ['mmd-sync', '--library', library, '--character', character];
}

/** The line decoded as MmdSyncResult. */
export function mmdSyncResult(line: string): MmdSyncResult {
  const o = resultLine(line) as unknown as MmdSyncResult;
  return { character: o.character, version: o.version, baked: o.baked, renamed: o.renamed, music: o.music, removed: o.removed,
    failed: o.failed.map((f) => ({ id: f.id, reason: f.reason, detail: f.detail })) };
}

interface MmdSyncPorts {
  /** `mmd-sync` for a character with its progress lines; null once `signal` stopped it. Throws the tool's failure. */
  run(character: string, progress: (p: ImportProgress) => void, signal: AbortSignal): Promise<MmdSyncResult | null>;
  /** Restarts the renderer and waits until it is back. */
  reload(): Promise<void>;
  /** The switch's current character. */
  current(): string | null;
  /** Gets every state. */
  send(state: MmdSyncState): void;
  log(line: string): void;
}

/** Keeps the shared MMD library baked into the current character: each new current character cancels the running sync and
 *  starts its own. A sync leaves switching free; imports refuse while it runs. */
export class MmdSync {
  private current: MmdSyncState = MMD_SYNC_IDLE;
  private readonly ports: MmdSyncPorts;
  private task: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  /** The character the last sync was started for. */
  private followed: string | null = null;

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
    if (current === null || current === this.followed) return this.task;
    this.followed = current;
    const previous = this.task;
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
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
        if (result.baked.length + result.renamed.length + result.music.length + result.removed.length > 0 && this.ports.current() === current) {
          await this.ports.reload();
        }
      } catch (e) {
        this.ports.log(`mmd-sync ${current} failed: ${errorText(e)}`);
      }
      if (abort.signal.aborted) return;
      const s = this.current;
      this.set({ running: false, character: null, total: s.total, done: s.done, failed, stage: null, fraction: s.fraction });
    })();
    return this.task;
  }

  /** 舞蹈 turned off: stops the running sync, idle once its tool has exited; the next follow starts again. */
  cancel(): void {
    this.abort?.abort();
    this.abort = null;
    this.followed = null;
    const task = this.task;
    void task.then(() => {
      if (this.task !== task || !this.current.running) return;
      this.set({ ...this.current, running: false, character: null, stage: null });
    });
  }

  /** Throws `busy` while a sync rewrites the current character's package. */
  checkIdle(): void {
    if (this.current.running) throw new MotionFailureError({ reason: 'busy', detail: i18n.t('appCommon:mmdSync.busy') });
  }
}
