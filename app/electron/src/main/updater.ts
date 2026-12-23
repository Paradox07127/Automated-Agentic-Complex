// In-app updates through Velopack from a GitHub repository's releases on the 更新渠道 setting's channel (稳定版 regular
// releases, 开发版 prereleases too; unset, the channel the build was packed with): a check shortly after start and every
// 6 hours, a failed one again sooner, and 检查更新 from the menus. A new version is only announced; it downloads after
// 下载 and applies on 立即重启更新, else at the next launch (velopackStartup's auto-apply).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateInfo, UpdateOptions } from 'velopack';
import { Backoff } from '../common/agentd.ts';
import { i18n } from '../common/i18n.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/** The part of velopack's UpdateManager the updater uses. */
export interface UpdateManagerPort {
  checkForUpdatesAsync(): Promise<UpdateInfo | null>;
  downloadUpdateAsync(update: UpdateInfo): Promise<void>;
  waitExitThenApplyUpdate(update: UpdateInfo): void;
}

export type UpdateChannel = 'stable' | 'beta';

/** What the sq.version vpk writes beside the executable says of this build: its channel (`osx-arm64-stable`, `win-x64-beta`) and
 *  the version whose release it came from; null without one. */
export function packedRelease(executableDir: string): { channel: string; version: string } | null {
  let manifest: string;
  try {
    manifest = readFileSync(join(executableDir, 'sq.version'), 'utf8');
  } catch {
    return null;
  }
  const field = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(manifest)?.[1];
  const channel = field('channel'), version = field('version');
  return channel !== undefined && version !== undefined ? { channel, version } : null;
}

/** The manager on `repo`'s releases, prereleases too when `prerelease`. */
export async function githubManager(repo: string, prerelease: boolean, options: UpdateOptions): Promise<UpdateManagerPort> {
  const { GithubSource, UpdateManager } = await import('velopack');
  return new UpdateManager(new GithubSource(repo, undefined, prerelease), options);
}

export interface UpdaterOptions {
  /** A packaged app with an update repository; otherwise nothing is checked and no manager is made. */
  enabled: boolean;
  /** 自动检查更新, read at each scheduled check; off leaves only 检查更新. */
  auto(): boolean;
  /** packedRelease's channel of the running build; null only where `enabled` is false. */
  packed: string | null;
  /** 更新渠道, read at each check. */
  channel(): UpdateChannel;
  /** Made at the first check and again when 更新渠道 changed or after a manager creation failure.
   *  Beta releases are GitHub prereleases; a stable manager must not read them, as Velopack reads only the newest 10 releases. */
  manager(prerelease: boolean, options: UpdateOptions): Promise<UpdateManagerPort>;
  /** Called after an update is downloaded for `channel` so a beta build without a saved channel keeps `'beta'` across updates. */
  preserveChannel?(channel: UpdateChannel): void;
  /** A native message box; the index of the button pressed. */
  ask(message: string, detail: string, buttons: string[]): Promise<number>;
  quit(): void;
  /** companion.log. */
  log(line: string): void;
}


export class Updater {
  private manager: { channel: UpdateChannel; made: Promise<UpdateManagerPort> } | null = null;
  private running: Promise<void> | null = null;
  /** A 检查更新 joined the check in flight: it reports what it found. */
  private manual = false;
  private downloaded: string | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  /** Checks failed in a row; the next scheduled retry waits on it. */
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** Quitting: a check still in flight returns into no dialog. */
  private stopped = false;
  private readonly o: UpdaterOptions;

  constructor(o: UpdaterOptions) {
    this.o = o;
  }

  start(): void {
    if (!this.o.enabled) return;
    const scheduled = () => {
      if (!this.o.auto()) return;
      void this.check(false).then(() => {
        // A check that failed (offline at start) is tried again sooner, further apart each time, until one gets through.
        clearTimeout(this.retry);
        if (this.failures > 0 && !this.stopped) this.retry = setTimeout(scheduled, Backoff.delay(this.failures) * FIRST_CHECK_MS);
      });
    };
    this.timers.push(setTimeout(scheduled, FIRST_CHECK_MS), setInterval(scheduled, CHECK_EVERY_MS));
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    clearTimeout(this.retry);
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
    let channel: UpdateChannel;
    // 更新渠道 changed since this check read it: what it found is the other channel's, so check the new one.
    const moved = () => {
      if (this.o.channel() === channel) return false;
      this.o.log(`update check: channel changed to ${this.o.channel()}, checking again`);
      return true;
    };
    try {
      channel = this.o.channel();
      if (this.manager?.channel !== channel) {
        const packed = this.o.packed!;
        const explicit = `${packed.replace(/-(stable|beta)$/, '')}-${channel}`;
        // 稳定版 on a beta build moves to the newest stable release, which may be older; 开发版 never goes down a version.
        const made = this.o.manager(channel === 'beta',
          { ExplicitChannel: explicit, AllowVersionDowngrade: channel === 'stable' && explicit !== packed, MaximumDeltasBeforeFallback: 10 });
        const slot = { channel, made };
        this.manager = slot;
        made.catch(() => {
          if (this.manager === slot) this.manager = null;
        });
      }
      manager = await this.manager.made;
      found = await manager.checkForUpdatesAsync();
      this.failures = 0;
      // A 检查更新 that got through answers for a scheduled retry still waiting.
      clearTimeout(this.retry);
      this.retry = undefined;
    } catch (e) {
      this.failures += 1;
      this.o.log(`update check failed: ${errorText(e)}`);
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.checkFailed'), errorText(e), [i18n.t('appMain:dialog.ok')]);
      return;
    }
    if (moved()) return this.run();
    if (found === null) {
      this.o.log('update check: up to date');
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.upToDate'), i18n.t('appMain:updater.upToDateDetail'), [i18n.t('appMain:dialog.ok')]);
      return;
    }
    const version = found.TargetFullRelease.Version;
    const older = found.IsDowngrade;
    this.o.log(`update check: ${version} available${older ? ', older than this build' : ''}`);
    // An older 稳定版 on a beta build is found again at every check: only 检查更新 offers it.
    if (this.stopped || (older && !this.manual)) return;
    if (this.downloaded === version) {
      // Downloaded and left for later: only 检查更新 asks again; otherwise it applies at the next launch.
      if (!this.manual) return;
    } else {
      if (await this.o.ask(
        i18n.t(older ? 'appMain:updater.older' : 'appMain:updater.found', { version }),
        i18n.t(older ? 'appMain:updater.olderDetail' : 'appMain:updater.foundDetail', { version }),
        [i18n.t('appMain:updater.download'), i18n.t('appMain:updater.later')],
      ) !== 0 || this.stopped) return;
      if (moved()) return this.run();
      try {
        await manager.downloadUpdateAsync(found);
      } catch (e) {
        this.o.log(`update download failed: ${errorText(e)}`);
        if (!this.stopped) await this.o.ask(i18n.t('appMain:updater.downloadFailed'), errorText(e), [i18n.t('appMain:dialog.ok')]);
        return;
      }
      this.downloaded = version;
      this.o.preserveChannel?.(channel);
      this.o.log(`update ${version} downloaded`);
    }
    if (this.stopped) return;
    // velopackStartup applies only a newer version, so an older one is never left for the next launch.
    if (await this.o.ask(
      i18n.t(older ? 'appMain:updater.olderDownloaded' : 'appMain:updater.downloaded', { version }),
      i18n.t(older ? 'appMain:updater.olderDownloadedDetail' : 'appMain:updater.downloadedDetail', { version }),
      older ? [i18n.t('appMain:updater.restart'), i18n.t('appMain:updater.notNow')]
        : [i18n.t('appMain:updater.restartNow'), i18n.t('appMain:updater.nextLaunch')],
    ) !== 0 || this.stopped) return;
    if (moved()) return this.run();
    try {
      manager.waitExitThenApplyUpdate(found);
    } catch (e) {
      this.o.log(`update apply failed: ${errorText(e)}`);
      if (!this.stopped) await this.o.ask(i18n.t('appMain:updater.applyFailed'), errorText(e), [i18n.t('appMain:dialog.ok')]);
      return;
    }
    this.o.quit();
  }
}
