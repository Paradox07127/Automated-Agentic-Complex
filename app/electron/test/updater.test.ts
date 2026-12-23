// main/updater.ts on a fake UpdateManager and fake dialogs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { UpdateInfo } from 'velopack';
import { CHECK_EVERY_MS, FIRST_CHECK_MS, packedRelease, Updater, type UpdaterOptions } from '../src/main/updater.ts';
import { settle } from './wait.ts';

/** An updater that finds `found` (null none, an error offline); each dialog answers `answer`: 0 its first button, 1 its second. */
function harness(o: Partial<UpdaterOptions> = {}) {
  const h = { calls: [] as string[], found: '0.3.0' as string | null | Error, older: false, answer: (_message: string): number | Promise<number> => 1 };
  const updater = new Updater({ enabled: true, auto: () => true, packed: 'osx-arm64-stable', channel: () => 'stable',
    manager: async (prerelease, options) => ({
      checkForUpdatesAsync: async () => {
        h.calls.push(`check ${options.ExplicitChannel}${prerelease ? ' prereleases' : ''}`);
        if (h.found instanceof Error) throw h.found;
        return h.found === null ? null : { TargetFullRelease: { Version: h.found }, IsDowngrade: h.older } as UpdateInfo;
      },
      downloadUpdateAsync: async (u) => { h.calls.push(`download ${u.TargetFullRelease.Version}`); },
      waitExitThenApplyUpdate: (u) => { h.calls.push(`apply ${u.TargetFullRelease.Version}`); },
    }),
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

test('an update is downloaded and installed only when the user says so each time', async () => {
  const h = harness();
  await h.updater.check(false);
  assert.deepEqual(h.take(), ['check osx-arm64-stable', 'ask 发现新版本 0.3.0']);
  h.answer = (message) => (message.startsWith('发现') ? 0 : 1);
  await h.updater.check(false);
  assert.deepEqual(h.take().slice(1), ['ask 发现新版本 0.3.0', 'download 0.3.0', 'ask 新版本 0.3.0 已下载完成']);
  // Left for the next start: only 检查更新 asks again.
  await h.updater.check(false);
  assert.deepEqual(h.take().slice(1), []);
  h.answer = () => 0;
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(1), ['ask 新版本 0.3.0 已下载完成', 'apply 0.3.0', 'quit']);
});

test('an older version is offered on 检查更新 only', async () => {
  const h = harness();
  h.older = true;
  await h.updater.check(false);
  assert.deepEqual(h.take().slice(1), []);
  await h.updater.check(true);
  assert.deepEqual(h.take().slice(1), ['ask 稳定版最新版本为 0.3.0（低于当前版本）']);
});

test('nothing is installed once the app quits, though a dialog was still open', async () => {
  const h = harness();
  h.answer = (message) => {
    if (message.includes('已下载')) h.updater.stop();
    return 0;
  };
  await h.updater.check(false);
  assert.deepEqual(h.take().slice(-2), ['download 0.3.0', 'ask 新版本 0.3.0 已下载完成']);
});

test('更新渠道 changed while a check is out: nothing of the old channel is installed, the new one is checked', async () => {
  let channel: 'stable' | 'beta' = 'beta';
  const h = harness({ channel: () => channel });
  h.answer = () => {
    channel = 'stable';
    return h.calls.filter((c) => c.startsWith('ask')).length === 1 ? 0 : 1;
  };
  await h.updater.check(false);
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
