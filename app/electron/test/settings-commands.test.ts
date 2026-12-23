// What she changes of config.json in chat, over a fake `/feed` (src/main/commands/settings.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { settingsCommands } from '../src/main/commands/settings.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { opsContext } from './ops-context.ts';
import { until } from './wait.ts';

test('her changes in chat and the page\'s are all kept; agentd restarts for them only once her turn ended and she is silent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-commands-')), path = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = () => JSON.parse(readFileSync(path, 'utf8')) as unknown;
  writeFileSync(path, JSON.stringify({ python: '/usr/bin/python3', plugins: { voice: false } }));
  const posted: unknown[] = [], restarts: string[][] = [], told: string[] = [];
  let speaking = true;
  const receive = settingsCommands(opsContext(dir, { settingsChanged: (keys) => { told.push(...keys); },
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, avatar: () => ({ kind: 'running' }), restart: () => {}, restartSoon: (rows) => { restarts.push(rows); } } }),
  { speaking: () => speaking, post: async (_path, body) => { posted.push(body); }, log: () => {} });
  const feed = (event: string, data: object) => receive({ event, id: '1', data: JSON.stringify(data) });

  feed('settings_save', { request_id: 'a', run_id: 'r1', values: { 'plugins.daily_brief': true, mute: true } });
  feed('settings_save', { request_id: 'b', run_id: 'r1', values: { proactive_speech: false } });
  saveSettings(path, { voice_volume: 0.5 });
  assert.ok(await until(2, () => posted.length === 2));
  assert.deepEqual(posted, [{ request_id: 'a' }, { request_id: 'b' }]);
  assert.deepEqual(config(), { python: '/usr/bin/python3', plugins: { voice: false, daily_brief: true }, mute: true, proactive_speech: false, voice_volume: 0.5 });
  assert.deepEqual(told.sort(), ['mute', 'plugins.daily_brief', 'proactive_speech']);

  feed('agent_run', { run_id: 'r1', phase: 'running' });
  feed('agent_run', { run_id: 'other', phase: 'completed' });
  feed('agent_run', { run_id: 'r1', phase: 'completed' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.flat().join(), '');
  speaking = false;
  assert.ok(await until(2, () => restarts.length > 0));
  assert.equal(restarts.flat().join(), 'plugins.daily_brief');

  writeFileSync(path, 'not json');
  feed('settings_save', { request_id: 'c', run_id: 'r2', values: { mute: false } });
  assert.ok(await until(2, () => posted.length === 3));
  assert.deepEqual([posted[2], readFileSync(path, 'utf8')], [{ request_id: 'c', error: 'config_unreadable' }, 'not json']);
});
