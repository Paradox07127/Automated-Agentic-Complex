// Hot keys the page or a conversation sets on Windows: the Windows helper refuses the Win key, so the shell must refuse it first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, parseChanges, planSave, Rejection, validateHotkey } from '../src/common/settings.ts';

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

test('a global hot key cannot take F2 or the key that opens 对话 from 快速输入, and one saved as F2 before stays', () => {
  for (const [platform, id, combo, conflictWith] of [['mac', 'hk_quick', 'f2', '重命名'], ['windows', 'hk_ptt', 'f2', '重命名'], ['mac', 'hk_page_home', 'f2', '重命名'],
    ['mac', 'hk_quick', 'command+j', '转到对话页'], ['mac', 'hk_ptt', 'control+j', '转到对话页'], ['windows', 'hk_quick', 'control+j', '转到对话页']] as const) {
    assert.deepEqual(validateHotkey(id, combo, () => ({}), null, platform), { ok: false, conflictWith }, `${platform} ${id} ${combo}`);
    assert.match(planSave({}, null, parseChanges({ [id]: combo }, platform), platform).error ?? '', new RegExp(`「${conflictWith}」`));
  }
  // The main window's keys do not reach 快速输入.
  assert.deepEqual(validateHotkey('hk_new', 'command+j', () => ({}), null, 'mac'), { ok: true });
  const saved = { hotkey_quick_input: 'f2' };
  assert.equal(current(saved, null, 'mac').values.hotkey_quick_input, 'f2');
  assert.deepEqual(planSave(saved, null, { mute: true }, 'mac').write, { mute: true });
  for (const platform of ['mac', 'windows'] as const) {
    const defaults = Object.fromEntries(Object.entries(current({}, null, platform).values).filter(([key]) => /^(hotkey_|voice_hotkey|key_)/.test(key)));
    assert.equal(planSave(saved, null, defaults, platform).error, undefined, `${platform} defaults`);
  }
});
