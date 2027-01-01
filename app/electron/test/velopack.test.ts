import assert from 'node:assert/strict';
import { test } from 'node:test';
import { velopackStartup } from '../src/main/velopack.ts';

test('the app starts without the update package', async () => {
  assert.equal(await velopackStartup(async () => { throw new Error('no module'); }), 'no module');
});

test('only the start that holds the instance lock applies an update, of the channel chosen now, and one that failed is not tried again at each start', async (t) => {
  const before = process.env.VELOPACK_RESTART;
  t.after(() => {
    if (before === undefined) delete process.env.VELOPACK_RESTART;
    else process.env.VELOPACK_RESTART = before;
  });
  const runs: unknown[] = [];
  let applies = true, downloaded = 'stable';
  // The native run applies nothing while the variable is set, and removes it.
  const sdk = async () => ({ VelopackApp: { build: () => ({ setAutoApplyOnStartup(on: boolean) { applies = on; }, onBeforeUninstallFastCallback() {},
    run() {
      runs.push(applies && process.env.VELOPACK_RESTART === undefined);
      delete process.env.VELOPACK_RESTART;
    } }) }, UpdateManager: class {
    getUpdatePendingRestart() { return { FileName: `AgenticComplex-0.3.5-osx-arm64-${downloaded}-full.nupkg` }; }
  } });
  const start = async (channel: 'stable' | 'beta' = 'stable') => {
    await velopackStartup(sdk);
    await velopackStartup(sdk, undefined, channel);
  };
  process.env.VELOPACK_RESTART = 'true';
  await start();
  assert.deepEqual(runs.splice(0), [false, false]);
  await start();
  assert.deepEqual(runs.splice(0), [false, true]);
  // The beta feed carries the stable releases too, under their own name.
  await start('beta');
  assert.deepEqual(runs.splice(0), [false, true]);
  downloaded = 'beta';
  await start('beta');
  assert.deepEqual(runs.splice(0), [false, true]);
  await start();
  assert.deepEqual(runs, [false, false]);
});
