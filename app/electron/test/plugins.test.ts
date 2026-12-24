import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentdArguments } from '../src/common/agentd.ts';
import { leavesService, parseConfig } from '../src/common/config.ts';
import { DEFAULT_PLUGINS, followed, oneChatSwitch, PLUGIN_IDS, pluginsInUse, readsOn, type Plugins, shellPlan } from '../src/common/plugins.ts';

test('a plug-in that is off starts nothing here and is off for agentd', () => {
  const config = parseConfig(JSON.stringify({ agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, support_dir: '/s', agentd_state_dir: '/st',
    characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }], plugins: { screen_awareness: true, light_ai: false } }),
  { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });
  assert.deepEqual(config.plugins, { ...DEFAULT_PLUGINS, screen_awareness: true, light_ai: false });
  const args = agentdArguments(config, { launcherScript: '/r/agentd_launcher.py', parentPid: 42, character: 'aster', platform: 'mac', uid: 501 });
  for (const id of PLUGIN_IDS) assert.equal(args[args.indexOf(id) - 1], config.plugins[id] ? '--plugin-on' : '--plugin-off', id);
  assert.ok(args.includes('--computer-control-socket'), 'computer_use can be turned on later without a restart');

  const started = (on: Partial<Plugins>) =>
    [...shellPlan({ ...Object.fromEntries(PLUGIN_IDS.map((id) => [id, false])) as Plugins, ...on })].sort();
  assert.deepEqual(started({}), []);
  // As agentd resolves them: without AI 对话 the look hot key has nothing to ask.
  const asking = { screen_reading: true, personal_agent: true, external_access: true };
  assert.deepEqual(started(asking), []);
  assert.deepEqual(started({ ...asking, light_ai: true }), ['context', 'reading']);
  assert.deepEqual(started({ voice: true }), ['pushToTalk']);
});

test('whoever could chat with another engine still can once 「AI 对话」 is the one switch', () => {
  const moved = (plugins: unknown) => oneChatSwitch({ mute: true, plugins });
  assert.deepEqual(moved({ light_ai: false, harness_bridge: true }), { mute: true, plugins: { light_ai: true } });
  assert.deepEqual(moved({ light_ai: false, harness_bridge: false }), { mute: true, plugins: { light_ai: false } });
  assert.deepEqual([moved({ light_ai: false }), moved('broken')], [null, null]);
});

test('while a restart waits a plug-in switched off reads nothing more and one switched on waits for it', () => {
  const running = { ...DEFAULT_PLUGINS, screen_awareness: true, voice: false };
  const now = pluginsInUse(running, { screen_awareness: false, voice: true });
  assert.deepEqual([now.screen_awareness, now.voice], [false, false]);
  assert.equal(shellPlan(now).has('attention'), false);
  assert.equal(readsOn(running, now), true, 'agentd would go on reading');
  assert.equal(readsOn(running, pluginsInUse(running, { screen_awareness: true, voice: false })), false);
});

test('agentd takes over the switches that need no restart and keeps the others until it restarts', () => {
  const running = { ...DEFAULT_PLUGINS, voice: true, screen_reading: true, screen_live: false };
  const now = followed(running, { voice: false, screen_reading: false, screen_live: true });
  assert.deepEqual(now, { ...running, screen_reading: false, screen_live: true });
});

test('a restart for a service that was turned off, moved or left for another engine or the built-in one does not wait: what it is sent would go on going there', () => {
  const config = (voice_provider: string, url: string, mode = 'url') => parseConfig(JSON.stringify({ agentd_dir: '/a/agentd', python: '/a/python',
    agentd_port: 48810, support_dir: '/s', agentd_state_dir: '/st', characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app' }],
    voice_provider, services: { tts_api: { mode, url } } }), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });
  const running = config('gsv_api', 'https://a.test/');
  assert.deepEqual([config('gsv_api', 'https://a.test/'), config('gsv_api', 'https://b.test/'), config('gsv_api', 'https://a.test/', 'off'),
    config('breeze_cpp', 'https://a.test/')].map((saved) => leavesService(running, saved)), [false, true, true, true]);
  assert.equal(leavesService(config('breeze_cpp', 'https://a.test/'), running), false);
  const motion = (mode: string) => parseConfig(JSON.stringify({ agentd_dir: '/a/agentd', python: '/a/python', agentd_port: 48810, support_dir: '/s', agentd_state_dir: '/st',
    characters: [], services: { motion: { mode, url: 'https://a.test/' } } }), { supportDir: '/support', agentdStateDir: '/state', catalog: () => null, platform: 'mac' });
  assert.deepEqual([leavesService(motion('url'), motion('app')), leavesService(motion('app'), motion('url')), leavesService(motion('app'), motion('off'))], [true, false, false]);
});
