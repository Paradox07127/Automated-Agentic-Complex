import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boot, BridgeFailure, handle, type Handler } from '../src/common/bridge.ts';
import { ORIGIN } from '../src/common/ui.ts';

const page = { mainFrame: true, origin: ORIGIN };

test('the desktopShortcut bit says whether this launch manages a desktop shortcut, on every surface', () => {
  for (const surface of ['main', 'stack', 'onboarding'] as const) {
    assert.equal(boot(surface, 'windows', null, [], false, 'zh-Hans', true).capabilities.desktopShortcut, true, surface);
    // A portable or --config launch on Windows, and every macOS launch: settings.desktopShortcut answers null.
    assert.equal(boot(surface, 'windows', null, [], false, 'zh-Hans', false).capabilities.desktopShortcut, false, surface);
    assert.equal(boot(surface, 'mac', null, [], false, 'zh-Hans', false).capabilities.desktopShortcut, false, surface);
  }
});

test('an op outside the surface, or outside ops.json, is op_not_allowed', () => {
  assert.deepEqual(handle('main', page, { op: 'stack.decide', args: [] }, new Map()), { ok: false, error: { code: 'op_not_allowed', detail: 'stack.decide' } });
  assert.deepEqual(handle('stack', page, { op: 'settings.save', args: [] }, new Map()), { ok: false, error: { code: 'op_not_allowed', detail: 'settings.save' } });
  assert.deepEqual(handle('onboarding', page, { op: 'app.info', args: [] }, new Map()), { ok: false, error: { code: 'op_not_allowed', detail: 'app.info' } });
  for (const op of ['app.nope', 'constructor', '__proto__', '', 'app.info ']) {
    assert.deepEqual(handle('main', page, { op, args: [] }, new Map()), { ok: false, error: { code: 'op_not_allowed', detail: op } }, JSON.stringify(op));
  }
});

test("a handler's failure is reported with the op and its code only, never the arguments or the detail; a success is not", async () => {
  const reported: [string, string][] = [];
  const handlers = new Map<string, Handler>([
    ['avatar.playAction', () => { throw new BridgeFailure('busy', '角色正在做别的动作'); }],
    ['app.info', () => { throw new Error('boom /Users/someone/secret'); }],
    ['avatar.stopAction', () => null],
  ]);
  const report = (op: string, code: string) => reported.push([op, code]);
  assert.deepEqual(await handle('main', page, { op: 'avatar.playAction', args: ['wave', 1] }, handlers, undefined, report),
    { ok: false, error: { code: 'busy', detail: '角色正在做别的动作' } });
  assert.equal((await handle('main', page, { op: 'app.info', args: [] }, handlers, undefined, report)).ok, false);
  assert.equal((await handle('main', page, { op: 'avatar.stopAction', args: [] }, handlers, undefined, report)).ok, true);
  assert.deepEqual(reported, [['avatar.playAction', 'busy'], ['app.info', 'failed']]);
});

test('malformed messages, subframes and foreign origins are refused before the op name', () => {
  for (const message of [null, 'app.info', { args: [] }, { op: 7 }, { op: 'app.info', args: 'x' }]) {
    assert.deepEqual(handle('main', page, message, new Map()), { ok: false, error: { code: 'invalid_args', detail: 'expected {op, args}' } }, JSON.stringify(message));
  }
  assert.deepEqual(handle('main', { mainFrame: false, origin: ORIGIN }, { op: 'app.info', args: [] }, new Map()),
    { ok: false, error: { code: 'forbidden_frame', detail: 'not the main frame' } });
  assert.deepEqual(handle('main', { mainFrame: true, origin: 'https://example.com' }, { op: 'app.info', args: [] }, new Map()),
    { ok: false, error: { code: 'forbidden_origin', detail: 'https://example.com' } });
});
