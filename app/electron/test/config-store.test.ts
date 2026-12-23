// config.json's cache and the config.json.lock it shares with agentd (src/main/config-store.ts).
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { ConfigStore, LOCK_STALE_MS, takeLock } from '../src/main/config-store.ts';
import { saveSettings } from '../src/main/ops/settings.ts';

function config(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'config-store-')), path = join(dir, 'config.json'), lock = `${path}.lock`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agedLock = () => {
    writeFileSync(lock, '', { flag: 'a' });
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
  };
  return { path, lock, agedLock, saved: () => JSON.parse(readFileSync(path, 'utf8')) as unknown };
}

test('a save keeps the key agentd wrote while holding config.json.lock', (t) => {
  const { path, lock, saved } = config(t);
  saveSettings(path, { mute: false });
  writeFileSync(lock, '');
  // agentd's hold: it writes its key and lets go 200 ms from now, while the save blocks this thread.
  const agentd = new Worker(`setTimeout(() => {
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(`${path}.tmp`)}, JSON.stringify({ mute: false, voice: 'on' }));
    fs.renameSync(${JSON.stringify(`${path}.tmp`)}, ${JSON.stringify(path)});
    fs.rmSync(${JSON.stringify(lock)});
  }, 200)`, { eval: true });
  saveSettings(path, { mute: true });
  void agentd.terminate();
  assert.deepEqual(saved(), { mute: true, voice: 'on' });
  assert.equal(existsSync(lock), false);
});

test('a lock left by a process that died does not hold a save up', { timeout: 10_000 }, (t) => {
  const { path, agedLock, saved } = config(t);
  agedLock();
  saveSettings(path, { mute: true });
  assert.deepEqual(saved(), { mute: true });
});

test('a save stands though its lock cannot be deleted', (t) => {
  const { path, lock, saved } = config(t);
  new ConfigStore().update(path, () => {
    // A directory cannot be deleted as a file, as on Windows a file another process has open.
    rmSync(lock);
    mkdirSync(lock);
    return { mute: true };
  });
  assert.deepEqual(saved(), { mute: true });
});

test('a holder that comes back after its lock went stale leaves the next holder\'s lock', (t) => {
  const { path, lock, agedLock } = config(t);
  const release = takeLock(path);
  agedLock();
  takeLock(path);
  release();
  assert.equal(existsSync(lock), true);
});

test('of two writers removing one stale lock, the later one leaves the lock the earlier one took since', (t) => {
  const { path, lock, agedLock } = config(t);
  agedLock();
  const { statSync } = fs;
  let looks = 0, inside = false, first = () => {}, held = false;
  // Between the later writer's look at the stale lock and its removal the earlier one takes its own; it lets go at the next look.
  fs.statSync = ((...args: Parameters<typeof statSync>) => {
    const st = statSync(...args);
    if (args[0] !== lock || inside) return st;
    inside = true;
    looks += 1;
    if (looks === 1) first = takeLock(path);
    else if (looks === 2) {
      held = existsSync(lock);
      first();
    }
    inside = false;
    return st;
  }) as typeof statSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.statSync = statSync;
    syncBuiltinESMExports();
  });
  takeLock(path);
  assert.deepEqual([looks >= 2, held], [true, true]);
});

test('an edit by hand shows at the next read; a config.json that is no JSON is never written over', (t) => {
  const { path } = config(t), store = new ConfigStore();
  store.update(path, () => ({ mute: false }));
  writeFileSync(path, '{"mute": true}');
  utimesSync(path, 5000, 5000);
  assert.deepEqual(store.peek(path), { mute: true });
  for (const text of ['{bad', '[1]']) {
    writeFileSync(path, text);
    assert.throws(() => store.update(path, () => ({ mute: false })));
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('a config.json that cannot be read keeps its settings through a save, and the app runs on its defaults', { skip: process.platform === 'win32' }, (t) => {
  const { path, saved } = config(t), store = new ConfigStore();
  store.update(path, () => ({ mute: true }));
  chmodSync(path, 0);
  assert.equal(new ConfigStore().peek(path), null);
  assert.throws(() => store.update(path, () => ({ mute: false })), { code: 'EACCES' });
  chmodSync(path, 0o600);
  assert.deepEqual(saved(), { mute: true });
});
