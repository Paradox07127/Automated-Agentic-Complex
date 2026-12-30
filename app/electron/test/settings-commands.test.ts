// What she changes of config.json in chat, over a fake `/feed` (src/main/commands/settings.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { settingsCommands } from '../src/main/commands/settings.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { opsContext, supervisor } from './ops-context.ts';
import { until } from './wait.ts';

test('her changes in chat and the page\'s are all kept; agentd restarts for them only once her turn ended and she is silent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-commands-')), path = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = () => JSON.parse(readFileSync(path, 'utf8')) as unknown;
  writeFileSync(path, JSON.stringify({ python: '/usr/bin/python3', plugins: { voice: false } }));
  const posted: unknown[] = [], restarts: string[][] = [], told: string[] = [];
  let speaking = true, status = 200;
  const notices: unknown[] = [];
  const agentd = { request: async (_method: string, _path: string, body: unknown) => { notices.push(body); return { status, body: Buffer.from('{}') }; } } as unknown as OpsContext['agentd'];
  const receive = settingsCommands(opsContext(dir, { agentd, settingsChanged: (keys) => { told.push(...keys); },
    supervisor: supervisor({ restartSoon: (rows) => { restarts.push(rows); } }) }),
  { speaking: () => speaking, post: async (_path, body) => { posted.push(body); }, log: () => {} });
  const feed = (event: string, data: object) => receive({ event, id: '1', data: JSON.stringify(data) });

  feed('settings_save', { request_id: 'a', run_id: 'r1', values: { 'plugins.screen_awareness': true, mute: true } });
  feed('settings_save', { request_id: 'b', run_id: 'r1', values: { proactive_speech: false } });
  saveSettings(path, { voice_volume: 0.5 });
  assert.ok(await until(2, () => posted.length === 2));
  assert.deepEqual(posted, [{ request_id: 'a', ok: true }, { request_id: 'b', ok: true }]);
  assert.deepEqual(config(), { python: '/usr/bin/python3', plugins: { voice: false, screen_awareness: true }, mute: true, proactive_speech: false, voice_volume: 0.5 });
  assert.deepEqual(told.sort(), ['mute', 'plugins.screen_awareness', 'proactive_speech']);

  feed('agent_run', { run_id: 'r1', phase: 'running' });
  feed('agent_run', { run_id: 'other', phase: 'completed' });
  feed('agent_run', { run_id: 'r1', phase: 'completed' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.flat().join(), '');
  speaking = false;
  assert.ok(await until(2, () => restarts.length > 0));
  assert.equal(restarts.flat().join(), 'plugins.screen_awareness');

  // What agentd takes without a restart: her reply about it is not cut off either.
  speaking = true;
  posted.length = told.length = notices.length = 0;
  feed('settings_save', { request_id: 'd', run_id: 'r3', values: { 'plugins.screen_reading': true, voice_provider: 'gsv_api' } });
  assert.ok(await until(2, () => posted.length === 1));
  feed('agent_run', { run_id: 'r3', phase: 'completed' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const { plugins, voice_provider } = config() as { plugins: object; voice_provider: string };
  assert.deepEqual([plugins, voice_provider, posted, told, notices],
    [{ voice: false, screen_awareness: true, screen_reading: true }, 'gsv_api', [{ request_id: 'd', ok: true }], [], []]);
  speaking = false;
  assert.ok(await until(2, () => told.length > 0));
  assert.deepEqual([notices, told, restarts.length], [[{ ui_language: 'zh-Hans' }], ['plugins.screen_reading', 'voice_provider'], 1]);

  // An undo comes from no turn of hers: once it is answered, only her voice holds the restart.
  speaking = true;
  feed('settings_save', { request_id: 'undo', run_id: null, values: { 'plugins.screen_awareness': false, mute: false } });
  assert.ok(await until(2, () => posted.length === 2));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.length, 1);
  speaking = false;
  assert.ok(await until(2, () => restarts.length === 2));
  assert.deepEqual(restarts[1], ['plugins.screen_awareness']);
  feed('settings_save', { request_id: 'silent', run_id: null, values: { proactive_speech: true } });
  assert.ok(await until(2, () => posted.length === 3));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.length, 2);

  // An engine agentd did not take: it restarts, or her words would go on to the one left, after her change as after the undo.
  status = 500;
  for (const [run_id, voice_provider] of [['r4', 'openai_speech'], [null, 'gsv_api']] as const) {
    restarts.length = 0;
    feed('settings_save', { request_id: 'e', run_id, values: { voice_provider } });
    assert.ok(await until(2, () => posted.length === (run_id === null ? 5 : 4)));
    if (run_id !== null) feed('agent_run', { run_id, phase: 'completed' });
    assert.ok(await until(2, () => restarts.length > 0), `restarted for ${voice_provider}`);
    assert.deepEqual(restarts, [['voiceProvider']]);
  }

  // agentd began without config.json and reads it now: a restart also when no switch that needs one is on, as nothing else runs yet.
  for (const rows of [['plugins.light_ai'], []]) {
    restarts.length = 0;
    feed('settings_restart', { request_id: 'late', rows });
    assert.ok(await until(2, () => restarts.length > 0), `restarted for ${rows.join() || 'no row'}`);
    assert.deepEqual([posted.pop(), restarts], [{ request_id: 'late', ok: true }, [rows]]);
  }

  writeFileSync(path, 'not json');
  feed('settings_save', { request_id: 'c', run_id: 'r2', values: { mute: false } });
  assert.ok(await until(2, () => posted.length === 6));
  assert.deepEqual([posted[5], readFileSync(path, 'utf8')], [{ request_id: 'c', ok: false, reason: 'config_unreadable' }, 'not json']);
});
