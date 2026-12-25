import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, planSave, schema, snapshot, type SettingValue } from '../src/common/settings.ts';

test('while the user has not said whether a switch may read what an earlier version did not, it is off, and agentd hears the answer', () => {
  const saved = { share_screen_text: 'ask', share_background_screenshots: 'ask' };
  const { values } = current(saved, null, 'mac'), read = (config: Record<string, SettingValue>) => snapshot(config, null, false, 'mac').saved;
  assert.deepEqual([values.share_screen_text, read(saved).wintext, values.share_background_screenshots, read(saved).bgshot], [false, null, false, null]);
  assert.equal(read({ share_screen_text: false }).wintext, false);
  const answer = (on: boolean) => planSave(saved, null, { share_screen_text: on, share_background_screenshots: on }, 'mac'), no = answer(false), yes = answer(true);
  assert.deepEqual(no.write, { share_screen_text: false, share_background_screenshots: false });
  assert.deepEqual(yes.write, { share_screen_text: true, share_background_screenshots: true });
  for (const plan of [no, yes]) assert.deepEqual(plan.effects, [{ kind: 'agentdLive', keys: ['share_screen_text', 'share_background_screenshots'] }]);
  assert.deepEqual(planSave(saved, null, { mute: true }, 'mac').write, { mute: true }, 'another save leaves the question open');
});

test('turning off a switch that deletes what was stored asks first', () => {
  assert.deepEqual(schema('mac').filter((row) => row.destructive).map((row) => row.id).sort(),
    ['agent_sessions', 'bgshot', 'shot', 'typing', 'wintext']);
});

test('nothing saved: what she reads is masked; on Windows the talk key is not AltGr and captures show her', () => {
  for (const platform of ['mac', 'windows'] as const) assert.equal(current({}, null, platform).values.redact_sensitive, true);
  assert.equal(current({}, null, 'windows').values.voice_hotkey, 'right_control');
  assert.deepEqual((['mac', 'windows'] as const).map((platform) => current({}, null, platform).values.hide_on_screen_capture), ['always', 'together']);
});

test('a hot key the system refused can be cleared for good', () => {
  const saved = { voice_hotkey: 'control+option+h' };
  assert.deepEqual(planSave(saved, null, { voice_hotkey: '' }, 'mac', saved).write, { voice_hotkey: '' });
});
