// The settings table (settings.ts ROWS over ITEMS): each web row has its item, and what the notify and avatar_click rows
// hold.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, planSave, type SettingValue } from '../src/common/settings.ts';

test('a save that narrows window text or screenshot consent revokes them in agentd', () => {
  const revokes = (saved: Record<string, SettingValue>, changes: Record<string, SettingValue>) =>
    planSave(saved, null, changes, 'mac').effects.filter((e) => e.kind === 'revoke');
  assert.deepEqual(revokes({ share_window_text: true, screen_context_level: 'focused' }, { screen_context_level: 'status' }),
    [{ kind: 'revoke', revoke: 'window_text', key: 'screen_context_level' }]);
  assert.deepEqual(revokes({ share_window_text: true, share_screenshots: true }, { share_window_text: false, share_screenshots: false }),
    [{ kind: 'revoke', revoke: 'window_text', key: 'share_window_text' }, { kind: 'revoke', revoke: 'screenshots', key: 'share_screenshots' }]);
  assert.deepEqual(revokes({ share_window_text: false }, { share_window_text: true, share_screenshots: true }), []);
});

test('clearing a hot key the system refused writes the clear, and the row no longer reads as unregistered', () => {
  const saved = { voice_hotkey: 'control+option+h' }, refused = { voice_hotkey: 'control+option+h' };
  const plan = planSave(saved, null, { voice_hotkey: '' }, 'mac', refused);
  assert.deepEqual(plan.write, { voice_hotkey: '' });
  assert.deepEqual(current({ ...saved, ...plan.write }, null, 'mac', refused).unregistered, {});
  // A refused default, which config.json does not store, is cleared the same way.
  const quick = { hotkey_quick_input: 'control+option+space' };
  assert.deepEqual(planSave({}, null, { hotkey_quick_input: '' }, 'mac', quick).write, { hotkey_quick_input: '' });
  // Saving the refused name again still counts as a change.
  assert.deepEqual(planSave({}, null, quick, 'mac', quick).write, quick);
});
