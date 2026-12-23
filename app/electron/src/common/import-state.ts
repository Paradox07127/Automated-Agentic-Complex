// The tools' progress lines, and the state `character.importState` answers and `character.onImport` sends.
import { IMPORT_IDLE, type ImportKind, type ImportStage, type ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import { MotionFailureError } from './character.ts';
import { i18n } from './i18n.ts';
import { isObject, parseJson } from './json.ts';

/** A tool's `{"event": "progress", ...}` stdout line, printed before the result line. */
export interface ImportProgress {
  stage: ImportStage;
  /** The whole subcommand's progress, 0–1. */
  fraction: number;
  /** `mmd-sync`'s entry counts. */
  total?: number;
  done?: number;
}

/** Null for any other line. */
export function parseProgress(line: string): ImportProgress | null {
  const p = parseJson(line);
  return isObject(p) && p.event === 'progress' ? p as unknown as ImportProgress : null;
}

/** Whether a bar showing `stage` at `fraction` should move to `p`: a new stage, or a change of 0.01 or more. */
export function moves(p: ImportProgress, stage: string | null, fraction: number): boolean {
  return p.stage !== stage || Math.abs(p.fraction - fraction) >= 0.01;
}

/** The state of the import running now; `send` gets each change. */
export class ImportTracker {
  state: ImportState = IMPORT_IDLE;
  private readonly send: (state: ImportState) => void;

  constructor(send: (state: ImportState) => void) {
    this.send = send;
  }

  private set(state: ImportState): void {
    this.state = state;
    this.send(state);
  }

  /** Runs `tool` with its progress lines shown, then `reload` at stage `reload`; idle again once either ends. While another
   *  import runs, throws `busy` and runs nothing. */
  async run<T>(kind: ImportKind, title: string, tool: (progress: (p: ImportProgress) => void) => Promise<T>,
    reload: () => Promise<void>): Promise<T> {
    if (this.state.running) throw new MotionFailureError({ reason: 'busy', detail: i18n.t('appMain:shared.switchingOrImporting') });
    this.set({ running: true, kind, title, stage: null, fraction: 0 });
    try {
      const value = await tool((p) => {
        if (moves(p, this.state.stage, this.state.fraction)) this.set({ running: true, kind, title, stage: p.stage, fraction: p.fraction });
      });
      this.set({ running: true, kind, title, stage: 'reload', fraction: 1 });
      await reload();
      return value;
    } finally {
      this.set(IMPORT_IDLE);
    }
  }
}
