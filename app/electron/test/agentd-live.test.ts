// config.json's agentd settings as agentd is launched with and takes live: settings.ts defaults, wrong types refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdLive, ConfigError } from '../src/common/config.ts';

test('a missing key takes its default', () => {
  assert.deepEqual(agentdLive({}), {
    mute: false, proactive_speech: true, interaction_preset: 'balanced', redact_sensitive: true, share_page_text: false,
    share_window_text: false, share_typed_text: false, share_agent_sessions: true, share_screenshots: false,
  });
});

test('a stored value is kept, an unknown preset falls back and a wrong type is refused', () => {
  const flipped = { mute: true, proactive_speech: false, interaction_preset: 'active', redact_sensitive: false, share_page_text: true,
    share_window_text: true, share_typed_text: true, share_agent_sessions: false, share_screenshots: true };
  assert.deepEqual(agentdLive(flipped), flipped);
  assert.equal(agentdLive({ interaction_preset: 'loud' }).interaction_preset, 'balanced');
  assert.throws(() => agentdLive({ mute: 'yes' }), ConfigError);
  assert.throws(() => agentdLive({ interaction_preset: 3 }), ConfigError);
});
