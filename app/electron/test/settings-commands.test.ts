// What she changes of config.json in chat, over a fake `/feed` (src/main/commands/settings.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { settingsCommands } from '../src/main/commands/settings.ts';
import { saveSettings } from '../src/main/ops/settings.ts';
import { opsContext, supervisor } from './ops-context.ts';
import { until } from './wait.ts';

test('her changes in chat and the page\'s are all kept; agentd restarts for them only once her turn ended and she is silent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-commands-')), path = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = () => JSON.parse(readFileSync(path, 'utf8')) as unknown;
  writeFileSync(path, JSON.stringify({ python: '/usr/bin/python3', plugins: { voice: false } }));
  const posted: unknown[] = [], restarts: string[][] = [], told: string[] = [];
  let speaking = true;
  const receive = settingsCommands(opsContext(dir, { settingsChanged: (keys) => { told.push(...keys); },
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

  // A switch that needs no restart: her reply about it is not cut off either.
  speaking = true;
  posted.length = told.length = 0;
  feed('settings_save', { request_id: 'd', run_id: 'r3', values: { 'plugins.screen_reading': true } });
  assert.ok(await until(2, () => posted.length === 1));
  feed('agent_run', { run_id: 'r3', phase: 'completed' });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.deepEqual([(config() as { plugins: object }).plugins, posted, told],
    [{ voice: false, screen_awareness: true, screen_reading: true }, [{ request_id: 'd', ok: true }], []]);
  speaking = false;
  assert.ok(await until(2, () => told.length > 0));
  assert.deepEqual([posted, told, restarts.length], [[{ request_id: 'd', ok: true }, { ui_language: 'zh-Hans' }], ['plugins.screen_reading'], 1]);
  posted.length = 2;

  // An undo comes from no turn of hers: once it is answered, only her voice holds the restart.
  speaking = true;
  feed('settings_save', { request_id: 'undo', run_id: null, values: { 'plugins.screen_awareness': false, mute: false } });
  assert.ok(await until(2, () => posted.length === 3));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.length, 1);
  speaking = false;
  assert.ok(await until(2, () => restarts.length === 2));
  assert.deepEqual(restarts[1], ['plugins.screen_awareness']);
  feed('settings_save', { request_id: 'silent', run_id: null, values: { proactive_speech: true } });
  assert.ok(await until(2, () => posted.length === 4));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(restarts.length, 2);

  writeFileSync(path, 'not json');
  feed('settings_save', { request_id: 'c', run_id: 'r2', values: { mute: false } });
  assert.ok(await until(2, () => posted.length === 5));
  assert.deepEqual([posted[4], readFileSync(path, 'utf8')], [{ request_id: 'c', ok: false, reason: 'config_unreadable' }, 'not json']);
});
