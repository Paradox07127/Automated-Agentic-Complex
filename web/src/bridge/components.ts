// `components.*` (app/electron/src/main/ops/app.ts), re-exported by protocol.ts; agentd's own catalog is
// protocol/ui-bridge/components.mts.
import type { SettingValue } from './settings';

/** A component the shell launches with: the app's own copy, or the one agentd installed in the component store. */
export interface ComponentInUse {
  id: string;
  version: string;
  bytes: number;
  source: 'bundle' | 'store';
}

/** Main surface only. */
export interface ComponentsOps {
  /** null outside a packaged app, whose parts are the checkout's. */
  list(): Promise<ComponentInUse[] | null>;
  /** Downloads and installs `id`, then saves `changes` (settings rows by id) and restarts what runs with it. It goes on at the app's next start;
   *  `app.onRuntime`'s `installs` says how far it is. */
  install(id: string, changes: Record<string, SettingValue>): Promise<null>;
  /** Stops it, saving nothing; false when it had ended. */
  cancel(id: string): Promise<boolean>;
  /** Removes the installed copy and restarts what ran with it; false when the store has none. */
  remove(id: string): Promise<boolean>;
}
