// main/velopack.ts on a fake SDK, and the installed velopack package against app/packaging/velopack.lock.json.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { velopackStartup } from '../src/main/velopack.ts';

const ELECTRON = resolve(import.meta.dirname, '..');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('the startup handling loads the SDK and runs its builder once', async () => {
  const calls: string[] = [];
  await velopackStartup(async () => {
    calls.push('load');
    return { VelopackApp: { build: () => (calls.push('build'), { run: () => { calls.push('run'); } }) } };
  });
  assert.deepEqual(calls, ['load', 'build', 'run']);
});

test('the startup handling returns the failure of a missing package or native module instead of throwing', async () => {
  const missing = "Cannot find module './native/velopack_nodeffi_osx.node'";
  assert.equal(await velopackStartup(async () => { throw new Error(missing); }), missing);
  assert.equal(await velopackStartup(async () => ({ VelopackApp: { build: () => ({ run: () => { throw new Error(missing); } }) } })), missing);
  assert.equal(await velopackStartup(async () => ({ VelopackApp: { build: () => ({ run: () => {} }) } })), null);
});

test('the shell depends on the velopack package of the locked vpk version, with its win-x64 and macOS modules', () => {
  const lock = json(resolve(ELECTRON, '../packaging/velopack.lock.json'));
  assert.equal(lock.npm_version, lock.version);
  assert.equal(json(resolve(ELECTRON, 'package.json')).dependencies.velopack, lock.npm_version);
  assert.equal(json(resolve(ELECTRON, 'package-lock.json')).packages['node_modules/velopack'].version, lock.npm_version);
  const installed = resolve(ELECTRON, 'node_modules/velopack');
  assert.equal(json(resolve(installed, 'package.json')).version, lock.npm_version);
  const load = readFileSync(resolve(installed, 'lib/load.js'), 'utf8');
  assert.match(load, /native\/velopack_nodeffi_win_x64_msvc\.node/);
  assert.match(load, /"darwin-arm64": \(\) => require\("\.\/native\/velopack_nodeffi_osx\.node"\)/);
  assert.ok(existsSync(resolve(installed, 'lib/native/velopack_nodeffi_osx.node')));
});
