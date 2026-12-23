// What the renderer link reports to agentd (src/main/renderer/reports.ts), against a fake agentd that records each request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { storedSwitches } from '../src/common/looks.ts';
import { MOTION_OFFERS } from '../src/main/renderer/avatar-host.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { rendererReports } from '../src/main/renderer/reports.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { until } from './wait.ts';

function setup(settings: Record<string, unknown> = {}) {
  const calls: [string, unknown][] = [], state = { running: true, settings };
  const reports = rendererReports({
    agentd: { request: async (_method, path, json) => { calls.push([path, json]); return { status: 200, body: Buffer.from('{}') }; } },
    agentdRunning: () => state.running, settings: () => state.settings, log: () => {}, companionLog: () => {}, stroke: () => {},
  });
  return { reports, state, posted: (path: string) => calls.filter((c) => c[0] === path).map((c) => c[1]) };
}

test('the bubble plays from a clause\'s start, and ends or stops with it, also when the link is lost', () => {
  const { reports } = setup();
  const clause = (speech_id: string, state: 'started' | 'ended' | 'interrupted' | 'failed', utterance_id?: string) =>
    reports.options.onPlayback({ speech_id, clause_id: 'c', state, sample: 0, rate: 48000, ...(utterance_id !== undefined && { utterance_id }) });
  clause('0', 'started', 'u1');
  assert.deepEqual(reports.playback(), { u1: 'playing' });
  clause('0', 'ended', 'u1');
  assert.deepEqual(reports.playback(), { u1: 'ended' });
  clause('1', 'started', 'u1');
  // The link's connection_lost receipt has no utterance_id.
  clause('1', 'interrupted');
  clause('2', 'started', 'u2');
  clause('2', 'failed', 'u2');
  assert.deepEqual(reports.playback(), { u1: 'stopped', u2: 'stopped' });
});

test('agentd hears whether she is shown at each change while it runs, and when it starts', async () => {
  const { reports, state, posted } = setup();
  state.running = false;
  reports.visibility(true, 'user');
  state.running = true;
  reports.agentdReady();
  reports.visibility(false, 'fullscreen_exit');
  assert.ok(await until(1, () => posted('/avatar/visibility').length === 2));
  assert.deepEqual(posted('/avatar/visibility'), [{ visible: false, reason: 'user' }, { visible: true, reason: 'fullscreen_exit' }]);
});

test('with 状态影响行为 off agentd is told so when it starts', async () => {
  const { reports, posted } = setup({ state_affects_behavior: false });
  reports.agentdReady();
  assert.ok(await until(1, () => posted('/character/state/switch').length === 1));
  assert.deepEqual(posted('/character/state/switch'), [{ affects_behavior: false }]);
});

test('a motion the user turned off, a stopped speech and one cut by a lost link reach agentd', async () => {
  const { reports, state, posted } = setup({ action_switches: { aster: { wave: false } },
    motion_overrides: { aster: { chains: { wave: false }, pools: {}, blend_in: { nod: 0.5 }, notes: { wave: '不要挥手' } } } });
  const dir = mkdtempSync(join(tmpdir(), 'rep-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {},
    offers: MOTION_OFFERS, remembered: { hiddenLayers: () => null, modSettings: () => ({}), switches: (c) => storedSwitches(state.settings, c) }, ...reports.options });
  link.on(reports.linkEvent);
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link), prefs = () => posted('/behavior/motion_prefs');
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['actions', 'ack', 'motion_overrides', 'playback'] });
    a.send({ type: 'actions', character: 'aster', actions: [], switches: {} });
    assert.ok(await until(2, () => prefs().length === 1));
    const overrides = { chains: { wave: false }, pools: {}, blend_in: { nod: 0.5 } };
    assert.deepEqual(prefs()[0], { character_id: 'aster', action_switches: { wave: false }, motion_overrides: overrides });
    state.settings = { ...state.settings, action_switches: { aster: { wave: true } } };
    link.saveSwitches('aster', { wave: true }).catch(() => {});
    assert.ok(await until(1, () => prefs().length === 2));
    assert.deepEqual(prefs()[1], { character_id: 'aster', action_switches: { wave: true }, motion_overrides: overrides });

    a.send({ type: 'speech_cancelled', speech_id: 's0', reason: 'playback_failed' });
    a.send({ type: 'playback', speech_id: 's1', clause_id: 'c0', state: 'started', sample: 0, rate: 48000 });
    assert.ok(await until(1, () => posted('/speech/playback').length === 1));
    assert.deepEqual(posted('/speech/cancel'), [{ reason: 'error', speech_id: 's0' }]);
    a.close();
    assert.ok(await until(1, () => posted('/speech/playback').length === 2));
    assert.deepEqual(posted('/speech/playback')[1], { speech_id: 's1', clause_id: 'c0', state: 'interrupted', reason: 'connection_lost', sample: 0, rate: 48000 });
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
