// 录热键 (src/main/hotkeys/record.ts) on a fake main window, helper and clock: no key reaches the system.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import type { WebContents } from 'electron';
import { GlobalHotkeys } from '../src/common/desktop-hotkey.ts';
import { HotkeyRecorder } from '../src/main/hotkeys/record.ts';
import { windowHotkeys } from '../src/common/settings.ts';
import { closeShortcut, pageShortcut } from '../src/main/menus/app.ts';

const KEYS = windowHotkeys({}, 'windows');

test('on macOS the talk key is recorded by its place, as the helper registers it; every other key by the letter it types', async () => {
  for (const [platform, rule, name] of [['mac', 'hold', 'control+q'], ['mac', 'global', 'control+a'], ['windows', 'hold', 'control+a']] as const) {
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const recording = new HotkeyRecorder({ helper: null, platform, pause: () => {} }).record(rule, contents as unknown as WebContents);
    // AZERTY.
    contents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', code: 'KeyQ', key: 'a', control: true, alt: false, shift: false, meta: false });
    assert.equal(await recording, name, `${platform} ${rule}`);
  }
});

test('while a hot key is recorded our own hot keys reach the recording, and work again however it ends', { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const system = new Map<string, () => void>(), fired: string[] = [], talk: boolean[] = [];
  const keys = new GlobalHotkeys({ register: (accel, fn) => !!system.set(accel, fn), unregister: (accel) => { system.delete(accel); },
    log: () => {}, notify: () => {}, kept: () => {}, platform: 'mac' });
  keys.register('hotkey_selection', 'control+option+s', () => fired.push('selection'));
  const contents = Object.assign(new EventEmitter(), { destroyed: false, isDestroyed() { return this.destroyed; } });
  const recorder = new HotkeyRecorder({ helper: null, platform: 'mac', pause: (on) => talk.push(on) });
  const press = (code: string, key = '') => {
    const held = code === 'KeyS' ? system.get('Control+Alt+S') : undefined;
    if (held) held();
    else contents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', code, key, control: true, alt: true, shift: false, meta: false });
  };
  const ends: [string, () => void, string | null][] = [
    ['our key', () => press('KeyS'), 'control+option+s'], ['Esc', () => press('Escape'), null], ['15 s', () => mock.timers.tick(15_000), null],
    ['virtual keyboard', () => press('', 'F10'), 'control+option+f10'], ['virtual space', () => press('', ' '), 'control+option+space'],
    ['virtual Esc', () => press('', 'Escape'), null],
    ['navigation', () => contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }), null],
    ['crash', () => contents.emit('render-process-gone'), null], ['cancel', () => recorder.cancel(), null],
    ['close', () => { contents.destroyed = true; contents.emit('destroyed'); }, null],
  ];
  try {
    const ctrl = (key: string) => ({ type: 'keyDown', key, code: '', control: true, alt: false, shift: false, meta: false });
    for (const [name, end, recorded] of ends) {
      fired.length = talk.length = 0;
      const recording = recorder.record('global', contents as unknown as WebContents);
      assert.deepEqual([system.size, talk], [0, [true]], name);
      assert.equal(pageShortcut('windows', ctrl('4'), () => KEYS), null);
      assert.equal(closeShortcut('windows', ctrl('w'), () => KEYS), false);
      end();
      assert.equal(await recording, recorded, name);
      assert.equal(pageShortcut('windows', ctrl('4'), () => KEYS), '/character');
      assert.equal(closeShortcut('windows', ctrl('w'), () => KEYS), true);
      assert.deepEqual([fired, talk], [[], [true, false]], name);
      press('KeyS');
      assert.deepEqual(fired, ['selection'], name);
    }
  } finally {
    keys.stop();
    mock.timers.reset();
  }
});
