// main/updater.ts on a fake UpdateManager and fake dialogs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { UpdateInfo, UpdateOptions } from 'velopack';
import { CHECK_EVERY_MS, FIRST_CHECK_MS, packedChannel, type UpdateChannel, type UpdateManagerPort, Updater, updatesEnabled } from '../src/main/updater.ts';

const UPDATE = { TargetFullRelease: { Version: '0.3.0' } } as UpdateInfo;

/** An updater whose dialogs answer from `answers` (by message), whose calls land in `calls` and whose managers' arguments in `made`. */
function harness(o: { found?: UpdateInfo | null; enabled?: boolean; answers?: Record<string, number>; manager?: (prerelease: boolean) => Promise<UpdateManagerPort>;
  checked?: Promise<void>; download?: () => Promise<void>; auto?: () => boolean; packed?: string; channel?: () => UpdateChannel;
  preserveChannel?: (channel: UpdateChannel) => void; ask?: (message: string, detail: string, buttons: string[]) => Promise<number> } = {}) {
  const calls: string[] = [];
  const made: [boolean, UpdateOptions][] = [];
  const manager: UpdateManagerPort = {
    checkForUpdatesAsync: async () => {
      calls.push('check');
      await o.checked;
      return o.found === undefined ? UPDATE : o.found;
    },
    downloadUpdateAsync: async (u) => {
      calls.push(`download ${u.TargetFullRelease.Version}`);
      await o.download?.();
    },
    waitExitThenApplyUpdate: (u) => { calls.push(`apply ${u.TargetFullRelease.Version}`); },
  };
  const updater = new Updater({
    enabled: o.enabled ?? true,
    auto: o.auto ?? (() => true),
    packed: o.packed ?? 'osx-arm64-stable',
    channel: o.channel ?? (() => 'stable'),
    manager: o.manager ?? (async (prerelease, options) => {
      calls.push('manager');
      made.push([prerelease, options]);
      return manager;
    }),
    preserveChannel: o.preserveChannel,
    ask: o.ask ?? (async (message, detail, buttons) => {
      calls.push(`ask ${message}${detail ? ` (${detail})` : ''} [${buttons.join('/')}]`);
      return o.answers?.[message] ?? buttons.length - 1;
    }),
    quit: () => calls.push('quit'),
    log: (line) => calls.push(`log ${line}`),
  });
  return { calls, made, updater };
}

test('an automatic check that finds an update asks, and downloads only after 下载; 立即重启更新 applies and quits', async () => {
  const h = harness({ answers: { '发现新版本 0.3.0': 0, '新版本 0.3.0 已下载完成': 0 } });
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['manager', 'check', 'log update check: 0.3.0 available',
    'ask 发现新版本 0.3.0 (点击「下载」将在后台获取更新包，完成后再询问是否重启安装。) [下载/稍后提醒]', 'download 0.3.0',
    'log update 0.3.0 downloaded',
    'ask 新版本 0.3.0 已下载完成 (选择「立即重启更新」将退出并安装；选择「下次打开时更新」将在下次启动应用时自动安装。) [立即重启更新/下次打开时更新]',
    'apply 0.3.0', 'quit']);
});

test('稍后提醒 downloads nothing; 下次打开时更新 after a download leaves it for the next launch', async () => {
  const later = harness();
  await later.updater.check(false);
  assert.deepEqual(later.calls.filter((c) => !c.startsWith('log')), ['manager', 'check',
    'ask 发现新版本 0.3.0 (点击「下载」将在后台获取更新包，完成后再询问是否重启安装。) [下载/稍后提醒]']);

  const h = harness({ answers: { '发现新版本 0.3.0': 0 } });
  await h.updater.check(false);
  assert.ok(h.calls.includes('ask 新版本 0.3.0 已下载完成 (选择「立即重启更新」将退出并安装；选择「下次打开时更新」将在下次启动应用时自动安装。) [立即重启更新/下次打开时更新]'));
  assert.ok(!h.calls.includes('quit') && !h.calls.some((c) => c.startsWith('apply')));
  // The downloaded version again: an automatic check stays silent, 检查更新 asks to restart without a second download.
  h.calls.length = 0;
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['check', 'log update check: 0.3.0 available']);
  h.calls.length = 0;
  await h.updater.check(true);
  assert.deepEqual(h.calls, ['check', 'log update check: 0.3.0 available',
    'ask 新版本 0.3.0 已下载完成 (选择「立即重启更新」将退出并安装；选择「下次打开时更新」将在下次启动应用时自动安装。) [立即重启更新/下次打开时更新]']);
});

test('检查更新 with no update says 已是最新版本; an automatic one only logs', async () => {
  const h = harness({ found: null });
  await h.updater.check(true);
  assert.deepEqual(h.calls, ['manager', 'check', 'log update check: up to date', 'ask 已是最新版本 (当前已是该更新渠道的最新版本。) [确定]']);
  h.calls.length = 0;
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['check', 'log update check: up to date']);
});

test('a failed check shows its error on 检查更新 and is only logged when automatic', async () => {
  const h = harness({ manager: async () => ({
    checkForUpdatesAsync: async () => { throw new Error('rate limited'); },
    downloadUpdateAsync: async () => {}, waitExitThenApplyUpdate: () => {},
  }) });
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['log update check failed: rate limited']);
  await h.updater.check(true);
  assert.deepEqual(h.calls.slice(1), ['log update check failed: rate limited', 'ask 检查更新失败 (rate limited) [确定]']);
});

test('checks while one runs join it: one check, and a 检查更新 that joins gets its answer', async () => {
  let release = () => {};
  const h = harness({ found: null, checked: new Promise<void>((r) => { release = r; }) });
  const all = [h.updater.check(false), h.updater.check(false), h.updater.check(true)];
  release();
  await Promise.all(all);
  assert.deepEqual(h.calls, ['manager', 'check', 'log update check: up to date', 'ask 已是最新版本 (当前已是该更新渠道的最新版本。) [确定]']);
});

test('a dev run (unpackaged) makes no UpdateManager and starts no timer', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const h = harness({ enabled: false });
    h.updater.start();
    mock.timers.tick(CHECK_EVERY_MS * 2);
    await h.updater.check(true);
    assert.deepEqual(h.calls, []);
  } finally {
    mock.timers.reset();
  }
});

test('a packaged run of a build vpk did not pack (no sq.version) checks nothing; one it packed does', () => {
  assert.equal(updatesEnabled({ packagedRun: true, repo: true, packed: null }), false);
  assert.equal(updatesEnabled({ packagedRun: true, repo: true, packed: 'osx-arm64-stable' }), true);
});

test('a packaged run checks shortly after start and every 6 hours until stopped', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const h = harness({ found: null });
    h.updater.start();
    const checks = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      return h.calls.filter((c) => c === 'check').length;
    };
    assert.equal(await checks(FIRST_CHECK_MS - 1), 0);
    assert.equal(await checks(1), 1);
    assert.equal(await checks(CHECK_EVERY_MS - FIRST_CHECK_MS), 2);
    h.updater.stop();
    assert.equal(await checks(CHECK_EVERY_MS), 2);
  } finally {
    mock.timers.reset();
  }
});

test('with 自动检查更新 off the timers check nothing, 立即检查 still does, and turning it back on checks at the next tick', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    let auto = false;
    const h = harness({ found: null, auto: () => auto });
    h.updater.start();
    const checks = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      return h.calls.filter((c) => c === 'check').length;
    };
    assert.equal(await checks(FIRST_CHECK_MS), 0);
    assert.equal(await checks(CHECK_EVERY_MS - FIRST_CHECK_MS), 0);
    await h.updater.check(true);
    assert.equal(h.calls.filter((c) => c === 'check').length, 1);
    auto = true;
    assert.equal(await checks(CHECK_EVERY_MS), 2);
  } finally {
    mock.timers.reset();
  }
});

test('a missing native module is logged, throws nowhere and shows only on 检查更新', async () => {
  const h = harness({ manager: async () => { throw new Error("Cannot find module './native/velopack_nodeffi_osx.node'"); } });
  await h.updater.check(false);
  assert.deepEqual(h.calls, ["log update check failed: Cannot find module './native/velopack_nodeffi_osx.node'"]);
  await h.updater.check(true);
  assert.equal(h.calls.at(-1), "ask 检查更新失败 (Cannot find module './native/velopack_nodeffi_osx.node') [确定]");
});

test('a check in flight when the updater stops shows no dialog when it returns', async () => {
  let release = () => {};
  const h = harness({ answers: { '发现新版本 0.3.0': 0 }, checked: new Promise<void>((r) => { release = r; }) });
  const pending = h.updater.check(false);
  await new Promise((r) => setImmediate(r));
  h.updater.stop();
  release();
  await pending;
  assert.deepEqual(h.calls.filter((c) => c.startsWith('ask') || c.startsWith('download')), []);
});

test('a download that ends after the updater stops shows no dialog and applies nothing; a check after stop does not run', async () => {
  for (const fails of [false, true]) {
    let release = () => {};
    const h = harness({ answers: { '发现新版本 0.3.0': 0, '新版本 0.3.0 已下载完成': 0, '下载更新失败': 0 },
      download: () => new Promise<void>((resolve, reject) => { release = () => (fails ? reject(new Error('offline')) : resolve()); }) });
    const pending = h.updater.check(false);
    for (let i = 0; i < 10 && !h.calls.includes('download 0.3.0'); i += 1) await new Promise((r) => setImmediate(r));
    h.updater.stop();
    release();
    await pending;
    assert.deepEqual(h.calls.filter((c) => c.startsWith('ask') || c.startsWith('apply') || c === 'quit'),
      ['ask 发现新版本 0.3.0 (点击「下载」将在后台获取更新包，完成后再询问是否重启安装。) [下载/稍后提醒]'], String(fails));
    h.calls.length = 0;
    await h.updater.check(true);
    assert.deepEqual(h.calls, [], String(fails));
  }
});

test('更新渠道 picks the releases and channel at each check; only 稳定版 on a beta build may go down a version', async () => {
  for (const packed of ['osx-arm64-stable', 'osx-arm64-beta']) {
    let channel: UpdateChannel = 'stable';
    const h = harness({ found: null, packed, channel: () => channel });
    await h.updater.check(false);
    await h.updater.check(false);
    channel = 'beta';
    await h.updater.check(false);
    await h.updater.check(false);
    channel = 'stable';
    await h.updater.check(false);
    const options = (explicit: string) => ({ ExplicitChannel: explicit, AllowVersionDowngrade: explicit === 'osx-arm64-stable' && explicit !== packed, MaximumDeltasBeforeFallback: 10 });
    assert.deepEqual(h.made, [[false, options('osx-arm64-stable')], [true, options('osx-arm64-beta')], [false, options('osx-arm64-stable')]], packed);
    assert.deepEqual(h.made.map(([, o]) => o.AllowVersionDowngrade), packed === 'osx-arm64-stable' ? [false, false, false] : [true, false, true]);
    assert.equal(h.calls.filter((c) => c === 'check').length, 5);
  }
});

test('a 开发版 check in flight when 更新渠道 turns 稳定版 offers, downloads and applies nothing of 开发版 and checks 稳定版 again', async () => {
  let channel: UpdateChannel = 'beta';
  let release = () => {};
  const checked = new Promise<void>((r) => { release = r; });
  const calls: string[] = [];
  const fake = (version: string): UpdateManagerPort => ({
    checkForUpdatesAsync: async () => {
      calls.push(`check ${version}`);
      await checked;
      return { TargetFullRelease: { Version: version } } as UpdateInfo;
    },
    downloadUpdateAsync: async (u) => { calls.push(`download ${u.TargetFullRelease.Version}`); },
    waitExitThenApplyUpdate: (u) => { calls.push(`apply ${u.TargetFullRelease.Version}`); },
  });
  const manager = async (prerelease: boolean) => {
    calls.push(`manager ${prerelease}`);
    return fake(prerelease ? '0.4.0-beta.1' : '0.3.1');
  };
  // A 检查更新 joins the check in flight after the switch.
  const joined = harness({ channel: () => channel, manager, answers: { '发现新版本 0.3.1': 0, '发现新版本 0.4.0-beta.1': 0, '新版本 0.4.0-beta.1 已下载完成': 0 } });
  const all = [joined.updater.check(false)];
  await new Promise((r) => setImmediate(r));
  channel = 'stable';
  all.push(joined.updater.check(true));
  release();
  await Promise.all(all);
  assert.deepEqual([...calls, ...joined.calls.filter((c) => c.startsWith('ask'))], ['manager true', 'check 0.4.0-beta.1', 'manager false', 'check 0.3.1',
    'download 0.3.1',
    'ask 发现新版本 0.3.1 (点击「下载」将在后台获取更新包，完成后再询问是否重启安装。) [下载/稍后提醒]',
    'ask 新版本 0.3.1 已下载完成 (选择「立即重启更新」将退出并安装；选择「下次打开时更新」将在下次启动应用时自动安装。) [立即重启更新/下次打开时更新]']);

  // The switch while 发现新版本 is open: 下载 fetches nothing of 开发版.
  calls.length = 0;
  channel = 'beta';
  const open = harness({ channel: () => channel, manager, answers: { get '发现新版本 0.4.0-beta.1'() { channel = 'stable'; return 0; } } });
  await open.updater.check(false);
  assert.deepEqual(calls, ['manager true', 'check 0.4.0-beta.1', 'manager false', 'check 0.3.1']);
  assert.equal(open.calls.at(-1), 'ask 发现新版本 0.3.1 (点击「下载」将在后台获取更新包，完成后再询问是否重启安装。) [下载/稍后提醒]');
});

test('the packed channel is the <channel> of sq.version; a run without one has none', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sq-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(packedChannel(dir), null);
  const manifest = (channel: string) => `<?xml version="1.0" encoding="utf-8"?>\n<package><metadata><id>AgenticComplex</id>` +
    `<version>0.2.0-20261207.1</version><channel>${channel}</channel></metadata></package>`;
  writeFileSync(join(dir, 'sq.version'), manifest('osx-arm64-stable'));
  assert.equal(packedChannel(dir), 'osx-arm64-stable');
  writeFileSync(join(dir, 'sq.version'), manifest('win-x64-beta'));
  assert.equal(packedChannel(dir), 'win-x64-beta');
});

test('an older stable release found on a beta build (IsDowngrade) is only logged when automatic; 检查更新 offers it as older', async () => {
  const OLDER = { TargetFullRelease: { Version: '0.2.0-20261210.548' }, IsDowngrade: true } as UpdateInfo;
  const h = harness({ found: OLDER, packed: 'osx-arm64-beta' });
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['manager', 'check', 'log update check: 0.2.0-20261210.548 available, older than this build']);
  h.calls.length = 0;
  await h.updater.check(true);
  assert.deepEqual(h.calls, ['check', 'log update check: 0.2.0-20261210.548 available, older than this build',
    'ask 稳定版最新版本为 0.2.0-20261210.548（低于当前版本） (当前运行的是开发版。点击「下载」将切换回稳定版并降级至 0.2.0-20261210.548。) [下载/稍后提醒]']);
});

test('a rejected manager creation clears the cached slot so a later check retries and succeeds', async () => {
  let attempts = 0;
  const h = harness({
    found: null,
    manager: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient load error');
      return {
        checkForUpdatesAsync: async () => null,
        downloadUpdateAsync: async () => {},
        waitExitThenApplyUpdate: () => {},
      };
    },
  });
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['log update check failed: transient load error']);
  h.calls.length = 0;
  await h.updater.check(false);
  assert.deepEqual(h.calls, ['log update check: up to date']);
  assert.equal(attempts, 2);
});

test('stopping the updater while the restart confirmation dialog is open skips waitExitThenApplyUpdate and quit', async () => {
  let releaseRestart = () => {};
  const restartOpen = Promise.withResolvers<void>();
  const h = harness({
    ask: async (message, _detail, buttons) => {
      h.calls.push(`ask ${message} [${buttons.join('/')}]`);
      if (message.includes('已下载')) {
        restartOpen.resolve();
        await new Promise<void>((r) => { releaseRestart = r; });
        return 0;
      }
      return 0;
    },
  });
  const pending = h.updater.check(false);
  await restartOpen.promise;
  h.updater.stop();
  releaseRestart();
  await pending;
  assert.ok(!h.calls.some((c) => c.startsWith('apply')));
  assert.ok(!h.calls.includes('quit'));
});

test('preserveChannel is called after a successful download (for both restartNow and nextLaunch) and not when download fails', async () => {
  const preserved: UpdateChannel[] = [];
  const ok = harness({
    packed: 'osx-arm64-beta',
    channel: () => 'beta',
    answers: { '发现新版本 0.3.0': 0, '新版本 0.3.0 已下载完成': 1 },
    preserveChannel: (ch) => { preserved.push(ch); },
  });
  await ok.updater.check(false);
  assert.deepEqual(preserved, ['beta']);

  preserved.length = 0;
  const fail = harness({
    packed: 'osx-arm64-beta',
    channel: () => 'beta',
    answers: { '发现新版本 0.3.0': 0 },
    download: async () => { throw new Error('network'); },
    preserveChannel: (ch) => { preserved.push(ch); },
  });
  await fail.updater.check(false);
  assert.deepEqual(preserved, []);
});
