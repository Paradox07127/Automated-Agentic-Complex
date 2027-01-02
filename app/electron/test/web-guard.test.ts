import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WebContents } from 'electron';
import { ORIGIN } from '../src/common/ui.ts';
import { endHungPage, guardWebContents } from '../src/main/web-guard.ts';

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

test('a page that keeps failing does not fill the disk: a full ui.log moves to ui.log.1', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-log-')), uiLog = join(dir, 'ui.log'), full = 2 << 20;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, getURL: () => `${ORIGIN}/main.html` });
  writeFileSync(uiLog, 'x'.repeat(full));
  if (process.platform !== 'win32') chmodSync(uiLog, 0o644);
  guardWebContents(contents as unknown as WebContents, 'main', { origin: ORIGIN, openExternal() {}, popUpMenu() {}, uiLog, recordError() {} });
  contents.emit('console-message', { level: 'error', message: 'boom', lineNumber: 1, sourceId: 's' });
  assert.match(readFileSync(uiLog, 'utf8'), /^[^x]*boom.*\n$/);
  assert.equal(statSync(`${uiLog}.1`).size, full);
  if (process.platform !== 'win32') {
    for (const log of [uiLog, `${uiLog}.1`]) assert.equal(statSync(log).mode & 0o777, 0o600);
  }
});

test('a page that stays hung is an error once; one that answers again soon or ends is not', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told: string[] = [], contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
  guardWebContents(contents as unknown as WebContents, 'main', { origin: ORIGIN, openExternal() {}, popUpMenu() {}, uiLog: '', recordError: (e) => told.push(`${e.message} ${e.fault?.cause}`) });
  for (const over of ['responsive', 'destroyed']) {
    contents.emit('unresponsive');
    contents.emit(over);
    t.mock.timers.tick(60_000);
  }
  assert.deepEqual(told, []);
  contents.emit('unresponsive');
  t.mock.timers.tick(60_000);
  assert.deepEqual(told, ['page main unresponsive timed_out']);
});

test('a page that another program ended is no error; one the app ended because it hung is', () => {
  const told: string[] = [], contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, forcefullyCrashRenderer() { gone('killed'); } });
  const gone = (reason: string) => contents.emit('render-process-gone', {}, { reason, exitCode: 9 });
  guardWebContents(contents as unknown as WebContents, 'stack', { origin: ORIGIN, openExternal() {}, popUpMenu() {}, uiLog: '', recordError: (e) => told.push(`${e.req} ${e.fault?.cause}`) });
  gone('killed');
  endHungPage(contents as unknown as WebContents);
  gone('killed');
  gone('crashed');
  assert.deepEqual(told, ['page.stack timed_out', 'page.stack crashed']);
});
