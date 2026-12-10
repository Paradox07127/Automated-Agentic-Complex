// In-app updates through Velopack from a GitHub repository's releases on the channel the build was packed with: a check
// shortly after start and every 6 hours, and 检查更新 from the menus. A new version is only announced; it downloads after
// 下载 and applies on 立即重启更新, else at the next launch (velopackStartup's auto-apply).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateInfo } from 'velopack';
import { i18n } from '../common/i18n.ts';

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/** The part of velopack's UpdateManager the updater uses. */
export interface UpdateManagerPort {
  checkForUpdatesAsync(): Promise<UpdateInfo | null>;
  downloadUpdateAsync(update: UpdateInfo): Promise<void>;
  waitExitThenApplyUpdate(update: UpdateInfo): void;
}

/**
 * Whether the build is on a beta channel, by the `<channel>` of the sq.version vpk writes beside its executable; beta
 * releases are GitHub prereleases. A stable build must not follow prereleases: Velopack reads only the newest 10 releases.
 */
export function followsPrereleases(executableDir: string): boolean {
  let manifest: string;
  try {
    manifest = readFileSync(join(executableDir, 'sq.version'), 'utf8');
  } catch {
    return false;
  }
  return /<channel>[^<]*-beta<\/channel>/.test(manifest);
}

/** The manager on `repo`'s releases, prereleases too when `prerelease`, in the channel the running build was packed with. */
export async function githubManager(repo: string, prerelease: boolean): Promise<UpdateManagerPort> {
  const { GithubSource, UpdateManager } = await import('velopack');
  return new UpdateManager(new GithubSource(repo, undefined, prerelease));
}

export interface UpdaterOptions {
  /** A packaged app with an update repository; otherwise nothing is checked and no manager is made. */
  enabled: boolean;
  /** 自动检查更新, read at each scheduled check; off leaves only 检查更新. */
  auto(): boolean;
  /** Made at the first check; a failure (a missing native module) fails that check and the later ones. */
  manager(): Promise<UpdateManagerPort>;
  /** A native message box; the index of the button pressed. */
  ask(message: string, detail: string, buttons: string[]): Promise<number>;
  quit(): void;
  /** companion.log. */
  log(line: string): void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Updater {
  private manager: Promise<UpdateManagerPort> | null = null;
  private running: Promise<void> | null = null;
  /** A 检查更新 joined the check in flight: it reports what it found. */
  private manual = false;
  private downloaded: string | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  /** Quitting: a check still in flight returns into no dialog. */
  private stopped = false;
  private readonly o: UpdaterOptions;

  constructor(o: UpdaterOptions) {
    this.o = o;
  }

  start(): void {
    if (!this.o.enabled) return;
    const scheduled = () => {
      if (this.o.auto()) void this.check(false);
    };
    this.timers.push(setTimeout(scheduled, FIRST_CHECK_MS), setInterval(scheduled, CHECK_EVERY_MS));
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /** `manual` for 检查更新; a check while one runs joins it. */
  check(manual: boolean): Promise<void> {
    if (!this.o.enabled || this.stopped) return Promise.resolve();
    if (manual) this.manual = true;
    this.running ??= this.run().finally(() => {
      this.running = null;
      this.manual = false;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    let found: UpdateInfo | null;
    let manager: UpdateManagerPort;
    try {
      manager = await (this.manager ??= this.o.manager());
      found = await manager.checkForUpdatesAsync();
    } catch (e) {
      this.o.log(`update check failed: ${message(e)}`);
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.checkFailed'), message(e), [i18n.t('appMain:updater.ok')]);
      return;
    }
    if (found === null) {
      this.o.log('update check: up to date');
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.upToDate'), '', [i18n.t('appMain:updater.ok')]);
      return;
    }
    const version = found.TargetFullRelease.Version;
    this.o.log(`update check: ${version} available`);
    if (this.stopped) return;
    if (this.downloaded === version) {
      // Downloaded and left for later: only 检查更新 asks again; otherwise it applies at the next launch.
      if (!this.manual) return;
    } else {
      if (await this.o.ask(i18n.t('appMain:updater.found', { version }), '', [i18n.t('appMain:updater.download'), i18n.t('appMain:updater.later')]) !== 0 || this.stopped) return;
      try {
        await manager.downloadUpdateAsync(found);
      } catch (e) {
        this.o.log(`update download failed: ${message(e)}`);
        if (!this.stopped) await this.o.ask(i18n.t('appMain:updater.downloadFailed'), message(e), [i18n.t('appMain:updater.ok')]);
        return;
      }
      this.downloaded = version;
      this.o.log(`update ${version} downloaded`);
    }
    if (this.stopped) return;
    if (await this.o.ask(i18n.t('appMain:updater.downloaded', { version }), '', [i18n.t('appMain:updater.restartNow'), i18n.t('appMain:updater.nextLaunch')]) !== 0) return;
    try {
      manager.waitExitThenApplyUpdate(found);
    } catch (e) {
      this.o.log(`update apply failed: ${message(e)}`);
      await this.o.ask(i18n.t('appMain:updater.applyFailed'), message(e), [i18n.t('appMain:updater.ok')]);
      return;
    }
    this.o.quit();
  }
}
