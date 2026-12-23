import assert from 'node:assert/strict';
import { test } from 'node:test';
import { velopackStartup } from '../src/main/velopack.ts';

test('the app starts without the update package', async () => {
  assert.equal(await velopackStartup(async () => { throw new Error('no module'); }), 'no module');
});

test('only the start that holds the instance lock applies an update, and one that failed is not tried again at each start', async (t) => {
  const before = process.env.VELOPACK_RESTART;
  t.after(() => {
    if (before === undefined) delete process.env.VELOPACK_RESTART;
    else process.env.VELOPACK_RESTART = before;
  });
  const runs: unknown[] = [];
  let applies = true;
  // The native run applies nothing while the variable is set, and removes it.
  const sdk = async () => ({ VelopackApp: { build: () => ({ setAutoApplyOnStartup(on: boolean) { applies = on; }, onBeforeUninstallFastCallback() {},
    run() {
      runs.push(applies && process.env.VELOPACK_RESTART === undefined);
      delete process.env.VELOPACK_RESTART;
    } }) } });
  const start = async () => {
    await velopackStartup(sdk);
    await velopackStartup(sdk, undefined, true);
  };
  process.env.VELOPACK_RESTART = 'true';
  await start();
  assert.deepEqual(runs.splice(0), [false, false]);
  await start();
  assert.deepEqual(runs, [false, true]);
});
