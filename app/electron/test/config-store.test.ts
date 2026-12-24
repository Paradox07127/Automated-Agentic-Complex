// config.json's cache and its writes (src/main/config-store.ts).
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConfigStore } from '../src/main/config-store.ts';

function config(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'config-store-')), path = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { path, saved: () => JSON.parse(readFileSync(path, 'utf8')) as unknown };
}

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

test('while config.json is broken or gone the app runs on what it last read but shares nothing of the screen, and an edit that repairs it counts at once', (t) => {
  const { path } = config(t), store = new ConfigStore(), saved = { system_notifications: false, plugins: { dance: false } };
  store.update(path, () => ({ ...saved, share_window_text: true }));
  assert.equal(store.read(path)?.share_window_text, true);
  writeFileSync(path, '{"system_notifications": fal');
  assert.deepEqual(store.read(path), saved);
  rmSync(path);
  assert.deepEqual(store.read(path), saved);
  writeFileSync(path, '{"plugins": {"dance": true}}');
  assert.deepEqual(store.read(path), { plugins: { dance: true } });
});
