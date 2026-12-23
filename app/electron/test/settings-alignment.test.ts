import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSave, type SettingValue } from '../src/common/settings.ts';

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
