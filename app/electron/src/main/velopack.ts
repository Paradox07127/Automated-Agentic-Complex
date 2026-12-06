// Velopack's Setup.exe and Update.exe start the installed exe with --veloapp-install, -updated, -obsolete or -uninstall and
// a version; run() answers those by exiting the process, and otherwise returns. It also applies an update downloaded and
// left for later (auto-apply on startup, on by default).

/** The part of the velopack package the shell uses. */
export interface VelopackSdk {
  VelopackApp: { build(): { run(): void; onBeforeUninstallFastCallback?(callback: () => void): unknown } };
}

/** Velopack's startup handling; the package's native module for the platform ships beside dist/ in node_modules/velopack
 *  (build.mjs keeps it out of the bundle). The failure's message when the package or its module did not load or run, else
 *  null. */
export async function velopackStartup(load: () => Promise<VelopackSdk> = () => import('velopack'), beforeUninstall?: () => void): Promise<string | null> {
  try {
    const builder = (await load()).VelopackApp.build();
    if (beforeUninstall) builder.onBeforeUninstallFastCallback?.(beforeUninstall);
    builder.run();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
