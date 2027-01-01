// In-app updates through Velopack from a GitHub repository's releases on the 更新渠道 setting's channel (稳定版 regular
// releases, 开发版 prereleases too; unset, the channel the build was packed with): a check shortly after start and every
// 6 hours, a failed one again sooner, and 检查更新 from the menus. A check on its own tells of a new version once and offers it
// in 关于, 检查更新 asks in dialogs; it downloads after 下载 and applies on 立即重启更新, else at the next launch
// (velopackStartup's auto-apply).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UpdateInfo, UpdateOptions } from 'velopack';
import { Backoff } from '../common/agentd.ts';
import { i18n } from '../common/i18n.ts';
import { type Fault, faultOf } from '../../../../protocol/errors/fault.ts';
import type { UpdateOffer } from '../../../../protocol/ui-bridge/shell.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/** The part of velopack's UpdateManager the updater uses. */
export interface UpdateManagerPort {
  checkForUpdatesAsync(): Promise<UpdateInfo | null>;
  /** `progress` in whole percent. */
  downloadUpdateAsync(update: UpdateInfo, progress: (percent: number) => void): Promise<void>;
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
  /** The version last told of, over restarts. */
  told: { read(): string | undefined; write(version: string): void };
  /** Puts the new version into 信箱; false when agentd did not take it. */
  tell(version: string): Promise<boolean>;
  /** What 关于 offers now. */
  offer(update: UpdateOffer | null): void;
  /** A native message box; the index of the button pressed. */
  ask(message: string, detail: string, buttons: string[]): Promise<number>;
  quit(): void;
  /** companion.log. */
  log(line: string): void;
  /** An update could not be looked for, downloaded or put in. */
  failed(e: unknown, stage: 'check' | 'download' | 'apply'): void;
}

/** faultOf, and what Velopack tells of in words alone. */
export function updateFault(e: unknown): Partial<Fault> {
  const text = errorText(e);
  if (/checksum|size did not match/i.test(text)) return { ...faultOf(e), cause: 'file_corrupt' };
  return /^(Network|Http) error|timed out|connection (refused|reset|aborted|closed)/i.test(text) ? { cause: 'offline' } : faultOf(e);
}

const bytesOf = (update: UpdateInfo) => (update.DeltasToTarget.length > 0 ? null : update.TargetFullRelease.Size);

interface Found { manager: UpdateManagerPort; update: UpdateInfo; version: string; channel: UpdateChannel }

export class Updater {
  private manager: { channel: UpdateChannel; made: Promise<UpdateManagerPort> } | null = null;
  private running: Promise<void> | null = null;
  /** A 检查更新 joined the check in flight: it reports what it found. */
  private manual = false;
  /** The version the last check found. */
  private found: Found | null = null;
  private fetching: { version: string; done: Promise<void> } | null = null;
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

  /** 更新渠道 changed since `channel` was read: what a check found on it is the other channel's. */
  private moved(channel: UpdateChannel): boolean {
    if (this.o.channel() === channel) return false;
    this.o.log(`update check: channel changed to ${this.o.channel()}, checking again`);
    return true;
  }

  /** 下载 in 关于; rejects with why it failed. */
  download(): Promise<void> {
    return this.found && !this.moved(this.found.channel) ? this.fetch(this.found) : this.check(true);
  }

  /** 立即重启更新 in 关于; throws why it failed. */
  async install(): Promise<void> {
    if (!this.found || this.found.version !== this.downloaded || this.moved(this.found.channel)) return this.check(true);
    this.apply(this.found);
  }

  private async fetch({ manager, update, version, channel }: Found): Promise<void> {
    // One download at a time: the other channel's may still run.
    if (this.fetching && this.fetching.version !== version) await this.fetching.done.catch(() => {});
    const offer = (fraction: number) => this.o.offer({ version, state: 'downloading', fraction, bytes: bytesOf(update) });
    /** What the last check found, unless 更新渠道 changed since. velopackStartup applies only a newer version, so an older one is never left for the next launch. */
    const offerFound = () => {
      const now = this.found?.channel === this.o.channel() && !this.found.update.IsDowngrade ? this.found : null, ready = now !== null && now.version === this.downloaded;
      this.o.offer(now && { version: now.version, state: ready ? 'ready' : 'found', fraction: ready ? 1 : 0, bytes: bytesOf(now.update) });
    };
    this.fetching ??= { version, done: (async () => {
      offer(0);
      try {
        await manager.downloadUpdateAsync(update, (percent) => offer(percent / 100));
      } catch (e) {
        offerFound();
        this.o.log(`update download failed: ${errorText(e)}`);
        this.o.failed(e, 'download');
        throw e;
      }
      this.downloaded = version;
      this.o.preserveChannel?.(channel);
      this.o.log(`update ${version} downloaded`);
      offerFound();
    })().finally(() => { this.fetching = null; }) };
    return this.fetching.done;
  }

  private apply({ manager, update }: Found): void {
    try {
      manager.waitExitThenApplyUpdate(update);
    } catch (e) {
      this.o.log(`update apply failed: ${errorText(e)}`);
      this.o.failed(e, 'apply');
      throw e;
    }
    this.o.quit();
  }

  private async run(): Promise<void> {
    let update: UpdateInfo | null;
    let manager: UpdateManagerPort;
    let channel: UpdateChannel;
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
      update = await manager.checkForUpdatesAsync();
    } catch (e) {
      this.failures += 1;
      this.o.log(`update check failed: ${errorText(e)}`);
      this.o.failed(e, 'check');
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.checkFailed'), errorText(e), [i18n.t('appMain:dialog.ok')]);
      return;
    }
    if (this.moved(channel)) return this.run();
    this.failures = 0;
    // A 检查更新 that got through answers for a scheduled retry still waiting.
    clearTimeout(this.retry);
    this.retry = undefined;
    if (update === null) {
      this.found = null;
      this.o.offer(null);
      this.o.log('update check: up to date');
      if (this.manual && !this.stopped) await this.o.ask(i18n.t('appMain:updater.upToDate'), i18n.t('appMain:updater.upToDateDetail'), [i18n.t('appMain:dialog.ok')]);
      return;
    }
    const version = update.TargetFullRelease.Version;
    const older = update.IsDowngrade;
    const found = this.found = { manager, update, version, channel };
    this.o.log(`update check: ${version} available${older ? ', older than this build' : ''}`);
    if (this.stopped) return;
    // An older 稳定版 on a beta build is found again at every check: only 检查更新 offers it.
    if (older) {
      if (!this.fetching) this.o.offer(null);
    } else {
      if (!this.fetching) this.o.offer({ version, state: this.downloaded === version ? 'ready' : 'found', fraction: 0, bytes: bytesOf(update) });
      if (!this.manual && this.o.told.read() !== version && await this.o.tell(version)) this.o.told.write(version);
    }
    if (!this.manual || this.stopped) return;
    const failed = async (title: string, e: unknown) => {
      if (!this.stopped) await this.o.ask(title, errorText(e), [i18n.t('appMain:dialog.ok')]);
    };
    if (this.downloaded !== version) {
      if (await this.o.ask(
        i18n.t(older ? 'appMain:updater.older' : 'appMain:updater.found', { version }),
        i18n.t(older ? 'appMain:updater.olderDetail' : 'appMain:updater.foundDetail', { version }),
        [i18n.t('appMain:updater.download'), i18n.t('appMain:updater.later')],
      ) !== 0 || this.stopped) return;
      if (this.moved(channel)) return this.run();
      try {
        await this.fetch(found);
      } catch (e) {
        return failed(i18n.t('appMain:updater.downloadFailed'), e);
      }
      // The downloads window offers the restart.
      if (!older) return;
    }
    if (this.stopped) return;
    if (await this.o.ask(
      i18n.t(older ? 'appMain:updater.olderDownloaded' : 'appMain:updater.downloaded', { version }),
      i18n.t(older ? 'appMain:updater.olderDownloadedDetail' : 'appMain:updater.downloadedDetail', { version }),
      older ? [i18n.t('appMain:updater.restart'), i18n.t('appMain:updater.notNow')]
        : [i18n.t('appMain:updater.restartNow'), i18n.t('appMain:updater.nextLaunch')],
    ) !== 0 || this.stopped) return;
    if (this.moved(channel)) return this.run();
    try {
      this.apply(found);
    } catch (e) {
      await failed(i18n.t('appMain:updater.applyFailed'), e);
    }
  }
}
