import type { SettingValue } from '../../bridge';

/** A row saved but waiting for a backend restart: when it was last saved, and the value the running backend has (`old`). */
export interface Pending {
  at: number;
  old: SettingValue;
}

/** localStorage: the rows waiting for a backend restart, kept across pages and reloads. */
export const PENDING_KEY = 'ef.settings.pendingRestart';

export const loadPendingRestart = (): Record<string, Pending> => JSON.parse(localStorage.getItem(PENDING_KEY) ?? '{}') as Record<string, Pending>;
