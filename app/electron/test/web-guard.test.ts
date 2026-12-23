import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { ORIGIN } from '../src/common/ui.ts';
import { guardWebContents } from '../src/main/web-guard.ts';

test('a page stays on our own scheme: a web link opens in the browser, anything else and any new window opens nowhere', () => {
  const opened: string[] = [];
  let open = (_: { url: string }): unknown => null;
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler(handler: typeof open) { open = handler; } });
  guardWebContents(contents as unknown as WebContents, 'main', { origin: ORIGIN, openExternal: (url) => opened.push(url), popUpMenu() {}, uiLog: '', recordError() {} });
  const stopped = (url: string, isMainFrame = true) => {
    let prevented = false;
    contents.emit('will-frame-navigate', { url, isMainFrame, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  assert.equal(stopped(`${ORIGIN}/stack.html#/bubble`), false);
  for (const url of ['file:///etc/passwd', 'agentic-complex-ui://other/main.html']) assert.equal(stopped(url), true, url);
  assert.equal(stopped('https://example.com/frame', false), true);
  assert.deepEqual(opened, []);
  assert.equal(stopped('https://example.com/a'), true);
  for (const url of ['https://example.com/new', `${ORIGIN}/main.html`, 'mailto:a@b.c']) assert.deepEqual(open({ url }), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.com/a', 'https://example.com/new']);
});
