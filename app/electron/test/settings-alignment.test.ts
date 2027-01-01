import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, parseChanges, planSave, schema, snapshot, type SettingValue, validateHotkey } from '../src/common/settings.ts';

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

test('a value only the other system offers is neither read nor saved, and its refusal does not offer it', () => {
  for (const [platform, id, key, value, back] of [['windows', 'hk_figure', 'figure_key', 'command', 'option'], ['mac', 'capHide', 'hide_on_screen_capture', 'together', 'never']] as const) {
    assert.equal(current({ [key]: value }, null, platform).values[key], back);
    assert.throws(() => parseChanges({ [id]: value }, platform), (e: Error) => (e.message.match(new RegExp(value, 'g')) ?? []).length === 1, id);
  }
});

test('one save of both keys that turn and raise her keeps the one it changed', () => {
  const saved = { figure_key: 'option', figure_rise_key: 'shift' };
  const both = (figure_key: string, figure_rise_key: string) => planSave(saved, null, { figure_key, figure_rise_key }, 'mac').write;
  assert.deepEqual(both('option', 'option'), { figure_key: 'shift', figure_rise_key: 'option' });
  assert.deepEqual(both('shift', 'shift'), { figure_key: 'shift', figure_rise_key: 'option' });
  assert.deepEqual(planSave(saved, null, { figure_rise_key: 'option' }, 'mac').write, { figure_key: 'shift', figure_rise_key: 'option' });
});

test('a key the system refused is still taken for the other rows, and is refused in whatever spelling config.json has', () => {
  const saved = { hotkey_look: 'CTRL+ALT+V' }, refused = { hotkey_look: 'CTRL+ALT+V' };
  const { kept, unregistered } = current(saved, null, 'mac', refused);
  assert.deepEqual([kept, unregistered], [{}, { hk_look: 'control+option+v' }]);
  assert.deepEqual(validateHotkey('hk_quick', 'control+option+v', () => saved, null, 'mac', refused), { ok: false, conflictWith: '触发屏幕识读' });
  assert.notEqual(planSave(saved, null, { hotkey_quick_input: 'control+option+v' }, 'mac', refused).error, undefined);
  assert.equal(planSave(saved, null, { hotkey_quick_input: 'control+option+v', hotkey_look: '' }, 'mac', refused).error, undefined);
});
