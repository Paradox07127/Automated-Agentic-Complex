// main/velopack.ts on a fake SDK, and the installed velopack package against app/packaging/velopack.lock.json.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { velopackStartup } from '../src/main/velopack.ts';

const ELECTRON = resolve(import.meta.dirname, '..');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('the startup handling returns the failure of a missing package or native module instead of throwing', async () => {
  const missing = "Cannot find module './native/velopack_nodeffi_osx.node'";
  assert.equal(await velopackStartup(async () => { throw new Error(missing); }), missing);
  assert.equal(await velopackStartup(async () => ({ VelopackApp: { build: () => ({ run: () => { throw new Error(missing); } }) } })), missing);
  assert.equal(await velopackStartup(async () => ({ VelopackApp: { build: () => ({ run: () => {} }) } })), null);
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

test('the shell depends on the velopack package of the locked vpk version, with its win-x64 and macOS modules', () => {
  const lock = json(resolve(ELECTRON, '../packaging/velopack.lock.json'));
  assert.equal(lock.npm_version, lock.version);
  assert.equal(json(resolve(ELECTRON, 'package.json')).dependencies.velopack, lock.npm_version);
  assert.equal(json(resolve(ELECTRON, 'package-lock.json')).packages['node_modules/velopack'].version, lock.npm_version);
  const installed = resolve(ELECTRON, 'node_modules/velopack');
  assert.equal(json(resolve(installed, 'package.json')).version, lock.npm_version);
  for (const native of ['velopack_nodeffi_osx.node', 'velopack_nodeffi_win_x64_msvc.node']) assert.ok(existsSync(resolve(installed, 'lib/native', native)), native);
});
