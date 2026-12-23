// Hot keys the page or a conversation sets on Windows: the Windows helper refuses the Win key, so the shell must refuse it first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChanges, Rejection, validateHotkey } from '../src/common/settings.ts';

test('a hot key with the Win key is refused on Windows and still taken with ⌘ on macOS', () => {
  assert.deepEqual(validateHotkey('hk_quick', '⌘⌥K', () => ({}), null, 'windows'), { error: 'invalid_hotkey' });
  assert.deepEqual(validateHotkey('hk_quick', '⌃⌥K', () => ({}), null, 'windows'), { ok: true });
  assert.deepEqual(validateHotkey('hk_quick', '⌘⌥K', () => ({}), null, 'mac'), { ok: true });
  assert.throws(() => parseChanges({ hk_quick: '⌘⌥K' }, 'windows'), Rejection);
  assert.deepEqual(parseChanges({ hk_quick: '⌘⌥K' }, 'mac'), { hotkey_quick_input: 'option+command+k' });
});

test("a key the main window uses is taken, under that key's own name, on both systems", () => {
  for (const [platform, combo, conflictWith] of [['mac', '⌘F', '搜索设置'], ['mac', '⌘N', '派发任务'], ['windows', '⌃K', '搜索'], ['windows', '⌃2', '对话']] as const) {
    assert.deepEqual(validateHotkey('hk_quick', combo, () => ({}), null, platform), { ok: false, conflictWith });
  }
});
