// config.json's `plugins`: what agentd is told and what this shell starts (src/common/plugins.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdArguments } from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';
import { DEFAULT_PLUGINS, PLUGIN_IDS, type Plugins, shellPlan } from '../src/common/plugins.ts';
import { current, parseChanges, planSave, schema, settingValues, withSettings } from '../src/common/settings.ts';

const config = (o: Record<string, unknown> = {}) => parseConfig(JSON.stringify({
  agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }],
  support_dir: '/s', agentd_state_dir: '/st', ...o,
}), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });

const ctx = { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac' as const, uid: 501 };

/** Each `--plugin-on`/`--plugin-off` of the command line, as `[flag, id]`. */
const pluginFlags = (args: string[]) => args.flatMap((a, i) => (a === '--plugin-on' || a === '--plugin-off' ? [[a, args[i + 1]!]] : []));

test('agentd gets --plugin-on or --plugin-off as config.json sets each plug-in', () => {
  const on = agentdArguments(config({ plugins: { screen_awareness: true, light_ai: false, computer_use: true } }), ctx);
  const flags = Object.fromEntries(pluginFlags(on).map(([flag, id]) => [id, flag]));
  assert.deepEqual([flags.screen_awareness, flags.light_ai, flags.computer_use, flags.coding_sessions],
    ['--plugin-on', '--plugin-off', '--plugin-on', '--plugin-off']);
});

test('config.json without `plugins` reads the registry defaults; an id it names takes its value', () => {
  assert.deepEqual(config().plugins, DEFAULT_PLUGINS);
  assert.deepEqual(config({ plugins: { daily_brief: true } }).plugins, { ...DEFAULT_PLUGINS, daily_brief: true });
});

test('shellPlan: the surfaces and give-way always; screen awareness adds the recorders and the context capturer', () => {
  const plain = shellPlan(DEFAULT_PLUGINS);
  for (const s of ['surfaces', 'giveWay', 'pushToTalk'] as const) assert.ok(plain.has(s), s);
  for (const s of ['activity', 'timeline', 'context', 'control', 'attention', 'reading', 'hooks', 'sessions'] as const) {
    assert.ok(!plain.has(s), s);
  }
  const none = shellPlan(Object.fromEntries(PLUGIN_IDS.map((id) => [id, false])) as Plugins);
  assert.deepEqual([...none].sort(), ['giveWay', 'surfaces']);
  assert.ok(shellPlan({ ...DEFAULT_PLUGINS, light_ai: false }).has('pushToTalk'), 'push-to-talk is the voice plug-in\'s');
  assert.ok(!shellPlan({ ...DEFAULT_PLUGINS, voice: false }).has('pushToTalk'));
  const aware = shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true });
  for (const s of ['activity', 'timeline', 'context', 'surfaces', 'giveWay'] as const) assert.ok(aware.has(s), s);
  assert.ok(!aware.has('reading') && !aware.has('control'));
  assert.ok(shellPlan({ ...DEFAULT_PLUGINS, computer_use: true }).has('control'));
  const reading = shellPlan({ ...DEFAULT_PLUGINS, screen_reading: true });
  assert.ok(reading.has('reading') && reading.has('context') && !reading.has('activity'));
});

test('settings: plugins.<id> rows restart the backend; they read from and write into config.json\'s `plugins` object', () => {
  const rows = schema('mac').filter((r) => String(r.id).startsWith('plugins.'));
  assert.deepEqual(rows.map((r) => r.id), PLUGIN_IDS.map((id) => `plugins.${id}`));
  assert.ok(rows.every((r) => r.kind === 'toggle' && r.group === 'plugins'));
  assert.ok(rows.every((r) => r.restart === 'backend'), 'restart');
  assert.deepEqual(rows.filter((r) => r.id === 'plugins.light_ai' || r.id === 'plugins.voice').map((r) => [r.label, r.default]),
    [['AI 对话', true], ['语音', true]]);
  const saved = settingValues({ mute: true, plugins: { screen_awareness: true }, characters: [] });
  assert.deepEqual(saved, { mute: true, 'plugins.screen_awareness': true });
  assert.equal(current(saved, null, 'mac').values['plugins.screen_awareness'], true);
  assert.equal(current(saved, null, 'mac').values['plugins.coding_sessions'], false);
  const plan = planSave(saved, null, parseChanges({ 'plugins.coding_sessions': true }, () => {}, 'mac'), 'mac');
  assert.deepEqual([plan.write, plan.restart], [{ 'plugins.coding_sessions': true }, 'backend']);
  assert.deepEqual(withSettings({ mute: true, plugins: { screen_awareness: true } }, plan.write),
    { mute: true, plugins: { screen_awareness: true, coding_sessions: true } });
});
