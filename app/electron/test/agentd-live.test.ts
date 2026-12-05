// config.json's agentd settings as agentd is launched with and takes live: settings.ts defaults, a wrong type at its default.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdLive } from '../src/common/config.ts';

test('a missing key takes its default', () => {
  assert.deepEqual(agentdLive({}), {
    mute: false, proactive_speech: true, interaction_preset: 'balanced', redact_sensitive: true, share_page_text: false,
    share_window_text: false, share_typed_text: false, share_agent_sessions: false, share_screenshots: false,
  });
});

test('a stored value is kept, an unknown preset falls back and a wrong type takes its default with a warning', () => {
  const flipped = { mute: true, proactive_speech: false, interaction_preset: 'active', redact_sensitive: false, share_page_text: true,
    share_window_text: true, share_typed_text: true, share_agent_sessions: true, share_screenshots: true };
  assert.deepEqual(agentdLive(flipped), flipped);
  assert.equal(agentdLive({ interaction_preset: 'loud' }).interaction_preset, 'balanced');
  const warnings: string[] = [];
  const live = agentdLive({ mute: 'yes', interaction_preset: 3 }, warnings);
  assert.deepEqual([live.mute, live.interaction_preset], [false, 'balanced']);
  assert.deepEqual(warnings, ['字段 interaction_preset 类型错误，用默认值', '字段 mute 类型错误，用默认值']);
});
