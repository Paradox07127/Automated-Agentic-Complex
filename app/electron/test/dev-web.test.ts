// Pages from the vite dev server (src/common/dev-web.ts, src/main/dev-web.ts): only a repo launch takes `--dev-web-server`,
// only its pages get the loosened CSP, and navigation stays on the scheme either way.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devCsp, devWebServer } from '../src/common/dev-web.ts';
import { CSP } from '../src/common/ui.ts';

const VITE = 'http://127.0.0.1:5190';

test('only a repo launch takes the dev server, and only a loopback http origin', () => {
  const argv = ['electron', '.', '--config', '/tmp/c.json', '--dev-web-server', VITE];
  assert.equal(devWebServer(argv, false), VITE);
  assert.equal(devWebServer(argv, true), null);
  assert.equal(devWebServer(['electron', '.', '--dev-web-server', 'http://localhost:5190/'], false), 'http://localhost:5190');
  for (const url of ['https://127.0.0.1:5190', 'http://example.com:5190', 'http://127.0.0.1', 'http://127.0.0.1:5190/main.html',
    'http://127.0.0.1:5190/?x=1', 'not a url']) {
    assert.equal(devWebServer(['electron', '.', '--dev-web-server', url], false), null, url);
  }
  assert.equal(devWebServer(['electron', '.', '--dev-web-server'], false), null);
  assert.equal(devWebServer(['electron', '.'], false), null);
});

test('the dev CSP adds inline script and style and the HMR socket; the app CSP has none of them, and both let a page fetch the app\'s own files', () => {
  const dev = devCsp(VITE);
  assert.match(dev, /script-src agentic-complex-ui: 'unsafe-inline';/);
  assert.match(dev, /style-src agentic-complex-ui: 'unsafe-inline';/);
  assert.match(dev, /connect-src agentic-complex-ui: ws:\/\/127\.0\.0\.1:5190 http:\/\/127\.0\.0\.1:5190;/);
  assert.match(dev, /default-src 'none'/);
  assert.doesNotMatch(CSP, /unsafe-inline|ws:|http:/);
  assert.match(CSP, /connect-src agentic-complex-ui:;/);
});
