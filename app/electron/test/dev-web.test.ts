import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devWebServer } from '../src/common/dev-web.ts';

test('only a repo launch takes its pages from a dev server, and only from this machine', () => {
  const served = (url: string, packaged = false) => devWebServer(['electron', '.', '--dev-web-server', url], packaged);
  assert.equal(served('http://127.0.0.1:5190'), 'http://127.0.0.1:5190');
  assert.equal(served('http://127.0.0.1:5190', true), null);
  assert.equal(served('http://example.com:5190'), null);
});
