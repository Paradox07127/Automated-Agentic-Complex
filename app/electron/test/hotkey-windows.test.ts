// Hot keys the page or a conversation sets on Windows: the Windows helper refuses the Win key, so the shell must refuse it first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChanges, Rejection, validateHotkey } from '../src/common/settings.ts';

test('a hot key with the Win key is refused on Windows and still taken with ⌘ on macOS', () => {
  assert.deepEqual(validateHotkey('hk_quick', 'option+command+k', () => ({}), null, 'windows'), { error: 'invalid_hotkey' });
  assert.deepEqual(validateHotkey('hk_quick', 'control+option+k', () => ({}), null, 'windows'), { ok: true });
  assert.deepEqual(validateHotkey('hk_quick', 'option+command+k', () => ({}), null, 'mac'), { ok: true });
  assert.throws(() => parseChanges({ hk_quick: 'option+command+k' }, 'windows'), Rejection);
  assert.deepEqual(parseChanges({ hk_quick: 'option+command+k' }, 'mac'), { hotkey_quick_input: 'option+command+k' });
});

test('a key without a modifier, or a right key alone outside push-to-talk, is no hot key', () => {
  for (const name of ['k', 'shift+k', 'right_option', 'constructor+f1']) assert.deepEqual(validateHotkey('hk_quick', name, () => ({}), null, 'mac'), { error: 'invalid_hotkey' }, name);
  for (const [id, name] of [['hk_quick', 'f8'], ['hk_ptt', 'right_option']] as const) assert.deepEqual(validateHotkey(id, name, () => ({}), null, 'mac'), { ok: true }, name);
});

test("a key the main window uses is taken, under that key's own name, on both systems", () => {
  for (const [platform, combo, conflictWith] of [['mac', 'command+f', '搜索当前页'], ['mac', 'command+n', '派发任务'], ['windows', 'control+k', '搜索'],
    ['windows', 'control+2', '对话'], ['windows', 'control+w', '关闭窗口'], ['mac', 'command+w', '关闭窗口']] as const) {
    assert.deepEqual(validateHotkey('hk_quick', combo, () => ({}), null, platform), { ok: false, conflictWith });
  }
});
