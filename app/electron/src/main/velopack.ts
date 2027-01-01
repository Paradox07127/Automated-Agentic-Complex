// Velopack's Setup.exe and Update.exe start the installed exe with --veloapp-install, -updated, -obsolete or -uninstall and
// a version; run() answers those by exiting the process, and otherwise returns. Auto-applying a downloaded update on startup
// must run only after the single-instance lock is acquired so a second launch never spawns Update.exe/UpdateMac over a live
// instance.
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { UpdateChannel } from './updater.ts';

/** The part of the velopack package the shell uses. */
export interface VelopackSdk {
  VelopackApp: {
    build(): {
      run(): void;
      setAutoApplyOnStartup(autoApply: boolean): unknown;
      onBeforeUninstallFastCallback(callback: () => void): unknown;
    };
  };
  UpdateManager: new (source: string) => { getUpdatePendingRestart(): { FileName: string } | null };
}

/** Velopack's startup handling; the package's native module for the platform ships beside dist/ in node_modules/velopack
 *  (build.mjs keeps it out of the bundle). Without `apply` the lifecycle hooks run before single-instance
 *  locking without racing a running instance; call again with it once the instance lock is held. It is the channel
 *  chosen now: run() itself applies any newer update, so 稳定版 refuses a beta one downloaded before. The beta feed has both.
 *  Update.exe sets VELOPACK_RESTART for the app it starts after an update, applied or not; run() then does not apply, and
 *  removes it. The run without `apply` leaves it for the one with it, or a failing update would restart the app for ever.
 *  Returns the failure's message when the package or its module did not load or run, else null. */
export async function velopackStartup(
  load: () => Promise<VelopackSdk> = () => import('velopack'),
  beforeUninstall?: () => void,
  apply: UpdateChannel | null = null,
): Promise<string | null> {
  try {
    const { VelopackApp, UpdateManager } = await load(), builder = VelopackApp.build();
    builder.setAutoApplyOnStartup(apply === 'beta' || (apply === 'stable' && new UpdateManager('').getUpdatePendingRestart()?.FileName.endsWith('-beta-full.nupkg') === false));
    if (beforeUninstall) builder.onBeforeUninstallFastCallback(beforeUninstall);
    const restarted = process.env.VELOPACK_RESTART;
    builder.run();
    if (apply === null && restarted !== undefined) process.env.VELOPACK_RESTART = restarted;
    return null;
  } catch (e) {
    return errorText(e);
  }
}
