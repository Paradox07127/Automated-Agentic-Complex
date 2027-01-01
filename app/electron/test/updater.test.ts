// main/updater.ts on a fake UpdateManager and fake dialogs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { UpdateInfo } from 'velopack';
import type { UpdateOffer } from '../../../protocol/ui-bridge/shell.mts';
import { CHECK_EVERY_MS, FIRST_CHECK_MS, packedRelease, updateFault, Updater, type UpdaterOptions } from '../src/main/updater.ts';
import { settle } from './wait.ts';

/** An updater that finds `found` (null none, an error offline); each dialog answers `answer`: 0 its first button, 1 its second. */
function harness(o: Partial<UpdaterOptions> = {}) {
  const h = { calls: [] as string[], offers: [] as (UpdateOffer | null)[], told: undefined as string | undefined, found: '0.3.0' as string | null | Error, older: false, downloads: async () => {}, answer: (_message: string): number | Promise<number> => 1 };
  const updater = new Updater({ enabled: true, auto: () => true, packed: 'osx-arm64-stable', channel: () => 'stable',
    manager: async (prerelease, options) => ({
      checkForUpdatesAsync: async () => {
        h.calls.push(`check ${options.ExplicitChannel}${prerelease ? ' prereleases' : ''}`);
        if (h.found instanceof Error) throw h.found;
        return h.found === null ? null : { TargetFullRelease: { Version: h.found, Size: 300 }, DeltasToTarget: [], IsDowngrade: h.older } as unknown as UpdateInfo;
      },
      downloadUpdateAsync: async (u, progress) => {
        h.calls.push(`download ${u.TargetFullRelease.Version}`);
        progress(40);
        await h.downloads();
      },
      waitExitThenApplyUpdate: (u) => { h.calls.push(`apply ${u.TargetFullRelease.Version}`); },
    }),
    told: { read: () => h.told, write: (version) => { h.told = version; } },
    failed: () => {},
    tell: async (version) => { h.calls.push(`tell ${version}`); return true; },
    offer: (update) => h.offers.push(update),
    ask: async (message) => {
      h.calls.push(`ask ${message}`);
      return h.answer(message);
    },
    quit: () => h.calls.push('quit'), log: () => {}, ...o });
  return Object.assign(h, { updater, take: () => h.calls.splice(0) });
}

test('a build knows its channel and the release it came from', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'packed-'));
  t.after(() => rmSync(dir, { recursive: true }));
  assert.equal(packedRelease(dir), null);
  writeFileSync(join(dir, 'sq.version'), '<package><metadata><id>app</id><version>0.3.0-beta.2</version><channel>win-x64-beta</channel></metadata></package>');
  assert.deepEqual(packedRelease(dir), { channel: 'win-x64-beta', version: '0.3.0-beta.2' });
});

test('a check on its own tells of each version once, over restarts too, and opens no dialog', async () => {
  const h = harness();
  await h.updater.check(false);
  assert.deepEqual(h.take(), ['check osx-arm64-stable', 'tell 0.3.0']);
  await h.updater.check(false);
  assert.deepEqual(h.take().slice(1), []);
  const next = harness();
  next.told = h.told;
  await next.updater.check(false);
  assert.deepEqual(next.take().slice(1), []);
  assert.deepEqual(next.offers, [{ version: '0.3.0', state: 'found', fraction: 0, bytes: 300 }]);
  next.found = '0.4.0';
  await next.updater.check(false);
  assert.deepEqual(next.take().slice(1), ['tell 0.4.0']);
});

test('a version agentd did not take is told of at the next check', async () => {
  let up = false;
  const told: string[] = [];
  const h = harness({ tell: async (version) => { if (up) told.push(version); return up; } });
  await h.updater.check(false);
  up = true;
  await h.updater.check(false);
  await h.updater.check(false);
  assert.deepEqual(told, ['0.3.0']);
});

test('关于 downloads on its key, shows how far it is, and installs on the next key only', async () => {
  const h = harness();
  await h.updater.check(false);
  h.take();
  await h.updater.download();
  assert.deepEqual(h.take(), ['download 0.3.0']);
  assert.deepEqual(h.offers.slice(1), [{ version: '0.3.0', state: 'downloading', fraction: 0, bytes: 300 }, { version: '0.3.0', state: 'downloading', fraction: 0.4, bytes: 300 },
    { version: '0.3.0', state: 'ready', fraction: 1, bytes: 300 }]);
  await h.updater.install();
  assert.deepEqual(h.take(), ['apply 0.3.0', 'quit']);
});

test('a version found on another channel during a download is downloaded too before it is installed', async () => {
  let channel: 'beta' | 'stable' = 'beta', end = () => {};
  const h = harness({ channel: () => channel });
  h.found = '0.4.0-beta.2';
  h.downloads = () => new Promise<void>((r) => { end = r; });
  await h.updater.check(false);
  const first = h.updater.download();
  await settle();
  channel = 'stable';
  h.found = '0.3.0';
  h.answer = () => 0;
  const second = h.updater.check(true);
  await settle(5);
  h.downloads = async () => {};
  end();
  await Promise.all([first, second]);
  await h.updater.install();
  assert.deepEqual(h.take().filter((c) => !c.startsWith('ask')).slice(-3), ['download 0.3.0', 'apply 0.3.0', 'quit']);
});

test('a download that ends or fails once a newer version was found, or on a channel left meanwhile, leaves what is found now on offer', async () => {
  const newer = { version: '0.4.0', state: 'found', fraction: 0, bytes: 300 };
  for (const [meanwhile, fails, offered] of [['newer', false, newer], ['channel', false, null], ['newer', true, newer], ['channel', true, null]] as const) {
    let channel: 'beta' | 'stable' = 'stable', end = () => {};
    const h = harness({ channel: () => channel });
    h.downloads = () => new Promise<void>((done, fail) => { end = fails ? () => fail(new Error('offline')) : done; });
    await h.updater.check(false);
    const download = h.updater.download().catch(() => {});
    await settle();
    if (meanwhile === 'newer') {
      h.found = '0.4.0';
      await h.updater.check(false);
    } else channel = 'beta';
    end();
    await download;
    assert.deepEqual(h.offers.at(-1), offered, `${meanwhile} ${fails}`);
  }
});

test('检查更新 asks before it downloads and before it installs', async () => {
  const h = harness();
  await h.updater.check(true);
  assert.deepEqual(h.take(), ['check osx-arm64-stable', 'ask 发现新版本 0.3.0']);
  h.answer = (message) => (message.startsWith('发现') ? 0 : 1);
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(1), ['ask 发现新版本 0.3.0', 'download 0.3.0']);
  // Left for the next start: only 检查更新 asks again.
  await h.updater.check(false);
  assert.deepEqual(h.take().filter((c) => c.startsWith('ask')), []);
  h.answer = () => 0;
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(1), ['ask 新版本 0.3.0 已下载完成', 'apply 0.3.0', 'quit']);
});

test('an older version is offered on 检查更新 only', async () => {
  const h = harness();
  h.older = true;
  await h.updater.check(false);
  assert.deepEqual([h.take().slice(1), h.offers], [[], [null]]);
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(1), ['ask 稳定版最新版本为 0.3.0（低于当前版本）']);
});

test('nothing is installed once the app quits, though a dialog was still open', async () => {
  const h = harness();
  h.answer = (message) => {
    if (message.includes('已下载')) h.updater.stop();
    return 0;
  };
  await h.updater.check(true);
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(-3), ['download 0.3.0', 'check osx-arm64-stable', 'ask 新版本 0.3.0 已下载完成']);
});

test('the check of a channel left meanwhile does not take the place of the one tried again for the new channel', async (t) => {
  let channel: 'beta' | 'stable' = 'stable';
  const h = harness({ channel: () => {
    if (channel === 'beta') h.found = new Error('offline');
    return channel;
  } }), checks = clock(t, h);
  h.found = new Error('offline');
  assert.equal(await checks(FIRST_CHECK_MS), 1);
  h.found = '0.3.0';
  const made = h.updater.check(true);
  channel = 'beta';
  await made;
  h.take();
  assert.equal(await checks(4 * FIRST_CHECK_MS), 1);
});

test('更新渠道 changed while a check is out: nothing of the old channel is installed, the new one is checked', async () => {
  let channel: 'stable' | 'beta' = 'beta';
  const h = harness({ channel: () => channel });
  h.answer = () => {
    channel = 'stable';
    return h.calls.filter((c) => c.startsWith('ask')).length === 1 ? 0 : 1;
  };
  await h.updater.check(true);
  assert.deepEqual(h.take(), ['check osx-arm64-beta prereleases', 'ask 发现新版本 0.3.0', 'check osx-arm64-stable', 'ask 发现新版本 0.3.0']);
});

function clock(t: TestContext, h: ReturnType<typeof harness>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  h.updater.start();
  /** How many checks went out in the next `ms`. */
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle(5);
    return h.take().filter((c) => c.startsWith('check')).length;
  };
}

test('自动检查更新 off checks nothing; on again, the next turn checks', async (t) => {
  let auto = false;
  const h = harness({ auto: () => auto }), checks = clock(t, h);
  h.found = null;
  assert.equal(await checks(CHECK_EVERY_MS), 0);
  auto = true;
  assert.equal(await checks(CHECK_EVERY_MS), 1);
});

test('a check that fails offline goes out again soon, then every 6 hours; one by hand meanwhile takes its place', async (t) => {
  const h = harness(), checks = clock(t, h);
  h.found = new Error('offline');
  assert.equal(await checks(FIRST_CHECK_MS), 1);
  assert.equal(await checks(FIRST_CHECK_MS), 1);
  h.found = null;
  await h.updater.check(true);
  h.take();
  assert.equal(await checks(CHECK_EVERY_MS - 2 * FIRST_CHECK_MS - 1), 0);
  assert.equal(await checks(1), 1);
});

test('a check or a download that failed is told with its step, and no network is told from a broken file or an error of the app', async () => {
  const failed: string[] = [];
  const h = harness({ failed: (e, stage) => failed.push(`${stage} ${updateFault(e).cause}`) });
  h.found = new Error('Network error: io: Connection refused');
  await h.updater.check(false);
  h.found = '0.4.0';
  await h.updater.check(false);
  h.downloads = async () => { throw new Error("SHA256 checksum mismatch for file '/Connections/x'"); };
  await assert.rejects(h.updater.download());
  h.found = new TypeError('x is not a function');
  await h.updater.check(false);
  assert.deepEqual(failed, ['check offline', 'download file_corrupt', 'check internal']);
});
