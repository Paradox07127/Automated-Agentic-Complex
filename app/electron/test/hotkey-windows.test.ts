// Hot keys the page or a conversation sets on Windows: the Windows helper refuses the Win key, so the shell must refuse it first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChanges, Rejection, validateHotkey } from '../src/common/settings.ts';

test('a hot key with the Win key is refused on Windows and still taken with ⌘ on macOS', () => {
  assert.deepEqual(validateHotkey('hk_quick', '⌘⌥K', () => ({}), null, 'windows'), { error: 'invalid_hotkey' });
  assert.deepEqual(validateHotkey('hk_quick', '⌃⌥K', () => ({}), null, 'windows'), { ok: true });
  assert.deepEqual(validateHotkey('hk_quick', '⌘⌥K', () => ({}), null, 'mac'), { ok: true });
  assert.throws(() => parseChanges({ hk_quick: '⌘⌥K' }, () => {}, 'windows'), Rejection);
  assert.deepEqual(parseChanges({ hk_quick: '⌘⌥K' }, () => {}, 'mac'), { hotkey_quick_input: 'option+command+k' });
});
