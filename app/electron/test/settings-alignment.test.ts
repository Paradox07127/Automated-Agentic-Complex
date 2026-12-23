// planSave (settings.ts): the agentd revokes a narrowing save brings, and the write that clears a refused hot key.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { i18n } from '../src/common/i18n.ts';
import { current, parseChanges, planSave, Rejection, type SettingValue } from '../src/common/settings.ts';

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

test('a text row refuses a value that is not text with its own rule, not the proxy address rule', () => {
  assert.deepEqual(parseChanges({ micDevice: 'BuiltInMicrophoneDevice' }, () => {}, 'mac'), { mic_device: 'BuiltInMicrophoneDevice' });
  assert.throws(() => parseChanges({ micDevice: 5 }, () => {}, 'mac'), (e: unknown) => e instanceof Rejection
    && e.message.endsWith(i18n.t('appCommon:config.textRule')) && !e.message.includes(i18n.t('settingsItems:messages.proxyRule')));
});
