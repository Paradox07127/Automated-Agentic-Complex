import assert from 'node:assert/strict';
import { test } from 'node:test';
import { savedDevModeReader } from '../src/main/wiring.ts';

test('the tray menu, with its 退出, does not wait for a page that hangs: it takes 开发者模式 as last read', { timeout: 5000 }, async () => {
  let answer: Promise<unknown> = new Promise(() => {});
  const read = savedDevModeReader({ pages: () => [{ isCrashed: () => false, executeJavaScript: () => answer }], packaged: true, log: () => {}, wait: async () => {} });
  assert.equal(await read(), false);
  answer = Promise.resolve('1');
  assert.equal(await read(), true);
  answer = new Promise(() => {});
  assert.equal(await read(), true);
});
