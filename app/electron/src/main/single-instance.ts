// One shell per support dir: a second one logs LOCKED and exits before it starts anything, and the first one brings its
// main window forward.
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { flushLogsSync } from './log.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';

/** Free bytes under this: Electron's refused lock may be one it could not make, not another instance's. */
const FULL_DISK_BYTES = 10 * 1024 * 1024;

export interface SingleInstanceOptions {
  /** `app.requestSingleInstanceLock`, after `userData` is set under the support dir, so that each support dir (a `--config`
   *  test run's too) has its own lock. */
  requestLock(): boolean;
  /** `app.on`: Electron emits `activate` (a relaunch of the running app) on macOS only. */
  on(event: 'second-instance' | 'activate', listener: () => void): void;
  /** Resolves once the shell has started, its main window can be opened. */
  ready: Promise<void>;
  /** Shows and focuses the main window, opening it when there is none. */
  showMain(): void;
  pid: number;
  appPath: string;
  log(line: string): void;
  /** Free bytes on the disk of `userData`; null when unknown. */
  freeBytes(): number | null;
  language(): UiLanguage;
  /** Whether a running instance holds the lock in `userData`; true when that cannot be told. */
  lockHeld(): boolean;
  /** A native alert, shown before the app is ready. */
  alert(title: string, detail: string): void;
}

/** false once LOCKED (or NO_SPACE, after its alert) is logged: the caller then exits 0. */
export function singleInstance(o: SingleInstanceOptions): boolean {
  if (!o.requestLock()) {
    const free = o.freeBytes();
    if (free !== null && free < FULL_DISK_BYTES && !o.lockHeld()) {
      o.log(`NO_SPACE pid=${o.pid} app=${o.appPath}: the single-instance lock cannot be made, the disk is full`);
      // Written before the alert, which the caller's exit follows; on a disk too full for it, on stderr.
      flushLogsSync(true);
      const lng = o.language();
      o.alert(i18n.t('appMain:diskFull.title', { lng }), i18n.t('appMain:diskFull.detail', { lng }));
      return false;
    }
    o.log(`LOCKED pid=${o.pid} app=${o.appPath}: another instance holds the single-instance lock`);
    return false;
  }
  const show = () => { void o.ready.then(() => o.showMain()); };
  o.on('second-instance', show);
  o.on('activate', show);
  return true;
}

/** Free bytes on the disk of `path` or its nearest existing parent; null when none can be read. */
export function diskFreeBytes(path: string): number | null {
  for (let p = path; ; p = dirname(p)) {
    try {
      const s = statfsSync(p);
      return s.bavail * s.bsize;
    } catch {
      if (dirname(p) === p) return null;
    }
  }
}
