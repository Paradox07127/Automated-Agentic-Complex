import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdArguments } from '../src/common/agentd.ts';
import { parseConfig } from '../src/common/config.ts';
import { DEFAULT_PLUGINS, PLUGIN_IDS, type Plugins, shellPlan } from '../src/common/plugins.ts';

test('a plug-in that is off starts nothing here and is off for agentd', () => {
  const config = parseConfig(JSON.stringify({ agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, support_dir: '/s', agentd_state_dir: '/st',
    characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], plugins: { screen_awareness: true, light_ai: false } }),
  { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });
  assert.deepEqual(config.plugins, { ...DEFAULT_PLUGINS, screen_awareness: true, light_ai: false });
  const args = agentdArguments(config, { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac', uid: 501 });
  for (const id of PLUGIN_IDS) assert.equal(args[args.indexOf(id) - 1], config.plugins[id] ? '--plugin-on' : '--plugin-off', id);

  const watching = ['activity', 'timeline', 'context', 'control', 'attention', 'reading', 'hooks', 'sessions', 'pushToTalk'] as const;
  const started = (on: Partial<Plugins>) => {
    const plan = shellPlan({ ...Object.fromEntries(PLUGIN_IDS.map((id) => [id, false])) as Plugins, ...on });
    return watching.filter((s) => plan.has(s));
  };
  assert.deepEqual(started({}), []);
  assert.deepEqual(started({ screen_reading: true }), ['context', 'reading']);
  assert.deepEqual(started({ computer_use: true }), ['control']);
  assert.deepEqual(started({ voice: true }), ['pushToTalk']);
});
