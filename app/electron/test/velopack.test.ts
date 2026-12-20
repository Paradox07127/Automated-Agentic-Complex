// main/velopack.ts on a fake SDK, and the installed velopack package against app/packaging/velopack.lock.json.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { velopackStartup } from '../src/main/velopack.ts';

test('the startup handling returns the failure of a missing package or native module instead of throwing', async () => {
  const missing = "Cannot find module './native/velopack_nodeffi_osx.node'";
  assert.equal(await velopackStartup(async () => { throw new Error(missing); }), missing);
  const builder = (run: () => void) => ({ VelopackApp: { build: () => ({ run, setAutoApplyOnStartup() {}, onBeforeUninstallFastCallback() {} }) } });
  assert.equal(await velopackStartup(async () => builder(() => { throw new Error(missing); })), missing);
  assert.equal(await velopackStartup(async () => builder(() => {})), null);
});

test('velopackStartup disables auto-apply by default and enables it only when explicitly requested after instance locking', async () => {
  const events: string[] = [];
  const fakeSdk = async () => ({
    VelopackApp: {
      build: () => ({
        setAutoApplyOnStartup: (v: boolean) => { events.push(`autoApply:${v}`); },
        onBeforeUninstallFastCallback: (cb: () => void) => { events.push('uninstallHook'); cb(); },
        run: () => { events.push('run'); },
      }),
    },
  });
  let cleaned = 0;
  assert.equal(await velopackStartup(fakeSdk, () => { cleaned += 1; }), null);
  assert.equal(cleaned, 1);
  assert.deepEqual(events, ['autoApply:false', 'uninstallHook', 'run']);

  events.length = 0;
  assert.equal(await velopackStartup(fakeSdk, undefined, true), null);
  assert.deepEqual(events, ['autoApply:true', 'run']);
});
