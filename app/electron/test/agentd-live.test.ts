// config.json's settings a running agentd rereads on `POST /settings/changed`, with no restart.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSave } from '../src/common/settings.ts';

test('a save of each live setting tells agentd, with no restart', () => {
  const changes = { mute: true, proactive_speech: false, interaction_preset: 'active', redact_sensitive: false, share_page_text: true,
    share_window_text: true, share_typed_text: true, share_agent_sessions: true, share_screenshots: true, share_background_screenshots: true, voice_volume: 0.45, ui_language: 'en' };
  for (const [key, value] of Object.entries(changes)) {
    const plan = planSave({}, null, { [key]: value }, 'mac');
    assert.deepEqual(plan.effects.find((e) => e.kind === 'agentdLive'), { kind: 'agentdLive', keys: [key] }, key);
    assert.equal(plan.restart, 'none', key);
  }
});
