import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, planSave, schema, type SettingValue } from '../src/common/settings.ts';

test('a save that narrows a sharing switch has agentd delete what it stored under it', () => {
  const revoked = (saved: Record<string, SettingValue>, changes: Record<string, SettingValue>) =>
    planSave(saved, null, changes, 'mac').effects.flatMap((e) => (e.kind === 'revoke' ? [e.revoke] : []));
  assert.deepEqual(revoked({ share_window_text: true, screen_context_level: 'focused' }, { screen_context_level: 'status' }), ['window_text']);
  for (const [key, kind] of [['share_window_text', 'window_text'], ['share_page_text', 'page_text'], ['share_typed_text', 'typed_text'],
    ['share_agent_sessions', 'agent_sessions'], ['share_screenshots', 'screenshots']] as const) {
    assert.deepEqual(revoked({ [key]: true }, { [key]: false }), [kind]);
    assert.deepEqual(revoked({ [key]: false }, { [key]: true }), []);
  }
});

test('turning off a switch that deletes what was stored asks first', () => {
  assert.deepEqual(schema('mac').filter((row) => row.destructive).map((row) => row.id).sort(),
    ['agent_sessions', 'bgshot', 'shot', 'typing', 'web', 'wintext']);
});

test('nothing saved: what she reads is masked; on Windows the talk key is not AltGr and captures show her', () => {
  for (const platform of ['mac', 'windows'] as const) assert.equal(current({}, null, platform).values.redact_sensitive, true);
  assert.equal(current({}, null, 'windows').values.voice_hotkey, 'right_control');
  assert.deepEqual((['mac', 'windows'] as const).map((platform) => current({}, null, platform).values.hide_on_screen_capture), ['always', 'never']);
});

test('a hot key the system refused can be cleared for good', () => {
  const saved = { voice_hotkey: 'control+option+h' };
  assert.deepEqual(planSave(saved, null, { voice_hotkey: '' }, 'mac', saved).write, { voice_hotkey: '' });
});
