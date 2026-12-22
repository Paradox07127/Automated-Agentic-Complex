// main/updater.ts on a fake UpdateManager and fake dialogs.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { UpdateInfo, UpdateOptions } from 'velopack';
import { CHECK_EVERY_MS, FIRST_CHECK_MS, type UpdateChannel, type UpdateManagerPort, Updater } from '../src/main/updater.ts';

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

test('a scheduled check that fails offline is tried again sooner, further apart each time, and back every 6 hours once one gets through', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    let online = false;
    const h = harness({ manager: async () => ({
      checkForUpdatesAsync: async () => {
        h.calls.push('check');
        if (!online) throw new Error('getaddrinfo ENOTFOUND api.github.com');
        return null;
      },
      downloadUpdateAsync: async () => {},
      waitExitThenApplyUpdate: () => {},
    }) });
    h.updater.start();
    const checks = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      return h.calls.filter((c) => c === 'check').length;
    };
    assert.equal(await checks(FIRST_CHECK_MS), 1);
    assert.equal(await checks(FIRST_CHECK_MS - 1), 1);
    assert.equal(await checks(1), 2);
    online = true;
    assert.equal(await checks(2 * FIRST_CHECK_MS - 1), 2);
    assert.equal(await checks(1), 3);
    assert.equal(h.calls.at(-1), 'log update check: up to date');
    assert.equal(await checks(CHECK_EVERY_MS - 4 * FIRST_CHECK_MS - 1), 3);
    assert.equal(await checks(1), 4);
    h.updater.stop();
  } finally {
    mock.timers.reset();
  }
});

test('a 检查更新 that gets through after a failed scheduled check calls off its retry: 稍后提醒 is not asked again before the next 6 hours', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    let online = false;
    const h = harness({ manager: async () => ({
      checkForUpdatesAsync: async () => {
        h.calls.push('check');
        if (!online) throw new Error('getaddrinfo ENOTFOUND api.github.com');
        return UPDATE;
      },
      downloadUpdateAsync: async () => {},
      waitExitThenApplyUpdate: () => {},
    }) });
    h.updater.start();
    const settle = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };
    const asked = () => h.calls.filter((c) => c.startsWith('ask 发现新版本')).length;
    await settle(FIRST_CHECK_MS);
    assert.equal(h.calls.filter((c) => c === 'check').length, 1);
    online = true;
    await h.updater.check(true);
    assert.equal(asked(), 1);
    await settle(CHECK_EVERY_MS - FIRST_CHECK_MS - 1);
    assert.deepEqual([h.calls.filter((c) => c === 'check').length, asked()], [2, 1]);
    await settle(1);
    assert.deepEqual([h.calls.filter((c) => c === 'check').length, asked()], [3, 2], 'the 6-hour check still asks');
    h.updater.stop();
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

test('a downloaded older 稳定版 offers 重启 and 以后 without promising the next launch; 重启 applies and quits', async () => {
  const OLDER = { TargetFullRelease: { Version: '0.2.9' }, IsDowngrade: true } as UpdateInfo;
  const asked = '较旧的版本 0.2.9 已下载完成';
  const question = `ask ${asked} (选择「重启」将退出并安装 0.2.9。选择「以后」可以之后点「立即检查」再决定。) [重启/以后]`;
  const later = harness({ found: OLDER, packed: 'osx-arm64-beta', answers: { '稳定版最新版本为 0.2.9（低于当前版本）': 0 } });
  await later.updater.check(true);
  assert.deepEqual(later.calls.filter((c) => c.startsWith('ask') || c.startsWith('download') || c.startsWith('apply') || c === 'quit'), [
    'ask 稳定版最新版本为 0.2.9（低于当前版本） (当前运行的是开发版。点击「下载」将切换回稳定版并降级至 0.2.9。旧版本可能读不了这个版本写下的数据；之后想回到开发版，需要重新安装开发版。) [下载/稍后提醒]',
    'download 0.2.9', question]);
  // 以后, then 检查更新: the same question again, without a second download.
  later.calls.length = 0;
  await later.updater.check(true);
  assert.deepEqual(later.calls.filter((c) => c.startsWith('ask') || c.startsWith('download')), [question]);

  const restart = harness({ found: OLDER, packed: 'osx-arm64-beta', answers: { '稳定版最新版本为 0.2.9（低于当前版本）': 0, [asked]: 0 } });
  await restart.updater.check(true);
  assert.deepEqual(restart.calls.slice(-3), [question, 'apply 0.2.9', 'quit']);
});
