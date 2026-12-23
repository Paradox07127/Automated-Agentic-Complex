// The downloads at the app's start (src/common/start-installs.ts), with the main window never opened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentdApi } from '../src/common/c6.ts';
import { startInstalls } from '../src/common/start-installs.ts';
import type { StartInstalls, WireComponentEntry, WireComponentJob, WireComponents } from '../../../protocol/ui-bridge/components.mts';

const offer = (id: string, version: string) => ({ id, version, installable: true }) as WireComponentEntry;

/** agentd's store and the shell; `poll` runs between two reads of the jobs. */
function app(available: WireComponentEntry[], poll: () => void) {
  const sent: string[] = [], used: { id: string }[] = [];
  const body: WireComponents = { store: { installed: [] }, index: { state: 'ready', reason: null, at: null, url_set: true }, available, jobs: [] };
  const state = { body, sent, used, live: true, shown: {} as StartInstalls,
    job: (id: string, over: Partial<WireComponentJob>) => { body.jobs = body.jobs.map((j) => (j.id === id ? { ...j, ...over } : j)); } };
  const installs = startInstalls({
    agentd: { json: async (method: string, path: string, json?: unknown) => {
      if (method === 'POST') sent.push([path.slice('/components/'.length), ...Object.values(json ?? {})].join(' '));
      if (path === '/components/install') body.jobs.push({ ...json as { id: string; version: string }, op: 'install', state: 'downloading', fraction: 0.4, reason: null });
      return { status: 200, body: body as unknown as Record<string, unknown> };
    } } as unknown as AgentdApi,
    used: () => used, saved: () => ({ 'plugins.voice': true, voice_provider: 'gsv_cpp', 'plugins.card_game': true }),
    wait: async () => poll(), changed: (list) => { state.shown = list; }, restart: (id) => { sent.push(`restart ${id}`); },
  });
  return { ...state, state, run: () => installs.run(() => state.live), told: installs.told,
    ended: (id: string, changed: boolean, running: boolean) => installs.ended(JSON.stringify({ seq: 1, id, changed, running })) };
}

test('what is on and not in the app is downloaded', async () => {
  const polls = [() => t.job('voice.gsv', { state: 'done' }), () => t.job('props.cardtable', { state: 'done' })];
  const t = app([offer('voice.gsv', '1.9.0'), offer('voice.gsv', '1.10.0'), offer('props.cardtable', '1.0.0')], () => {
    assert.equal((t.state.shown['props.cardtable'] as WireComponentJob).fraction, 0.4);
    polls.shift()!();
  });
  await t.run();
  assert.deepEqual(t.sent, ['install voice.gsv 1.10.0', 'install props.cardtable 1.0.0']);
  t.used.push({ id: 'voice.gsv' }, { id: 'props.cardtable' });
  await t.run();
  assert.deepEqual([t.state.shown, t.sent.length], [{}, 2]);
});

test('with no window open the backend starts again once with what was installed or removed, after the last download, and not for the mocap service', () => {
  const t = app([], () => {});
  t.ended('service.mocap', true, false);
  t.ended('voice.gsv', false, false);
  assert.deepEqual(t.sent, []);
  t.ended('voice.gsv', true, true);
  t.ended('props.cardtable', true, true);
  assert.deepEqual(t.sent, []);
  t.ended('harness.pi', false, false);
  assert.deepEqual(t.sent, ['restart props.cardtable']);
});

test('a restart of the backend under a download begins it again; a canceled one stays canceled, a failed one says why until a window showed it', async () => {
  const polls = [() => { t.state.live = false; }, () => { t.body.jobs = t.body.jobs.filter((j) => j.id !== 'voice.gsv'); }, () => t.job('props.cardtable', { state: 'failed', reason: 'sha256' })];
  const t = app([offer('voice.gsv', '1.0.0'), offer('props.cardtable', '1.0.0')], () => polls.shift()!());
  await t.run();
  Object.assign(t.state, { live: true });
  t.body.jobs = [];
  await t.run();
  await t.run();
  assert.deepEqual(t.sent, [0, 1].flatMap(() => ['install voice.gsv 1.0.0', 'install props.cardtable 1.0.0']));
  assert.deepEqual(Object.entries(t.state.shown).map(([id, at]) => [id, at.reason]), [['props.cardtable', 'sha256']]);
  t.told();
  assert.deepEqual(t.state.shown, {});
});

test('a stored copy the app cannot launch with is not downloaded over and over', async () => {
  const t = app([offer('voice.gsv', '1.0.0')], () => {});
  t.body.store.installed.push(...['voice.gsv', 'props.cardtable'].map((id) => ({ id, version: '1.0.0', bytes: 1, files: 1, platform: 'macos-arm64', broken: null })));
  await t.run();
  assert.deepEqual(t.sent, []);
});
