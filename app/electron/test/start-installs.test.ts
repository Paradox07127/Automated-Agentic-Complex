// The component downloads (src/common/start-installs.ts), with the main window never opened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentdApi } from '../src/common/c6.ts';
import { type InstallWishes, startInstalls } from '../src/common/start-installs.ts';
import type { SettingValue } from '../src/common/settings.ts';
import type { StartInstalls, WireComponentEntry, WireComponentJob, WireComponents } from '../../../protocol/ui-bridge/components.mts';

const offer = (id: string, version: string) => ({ id, version, installable: true }) as WireComponentEntry;

/** agentd's store and the shell; `poll` runs between two reads of the jobs. */
function app(available: WireComponentEntry[], poll: () => void, disk: { wishes: InstallWishes; config: Record<string, SettingValue> } = { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp', 'plugins.card_game': true } }) {
  const sent: string[] = [], used: { id: string; version: string }[] = [];
  const body: WireComponents = { store: { installed: [] }, index: { state: 'ready', reason: null, at: null, url_set: true }, available, jobs: [] };
  const state = { body, sent, used, live: true, shown: {} as StartInstalls,
    job: (id: string, over: Partial<WireComponentJob>) => { body.jobs = body.jobs.map((j) => (j.id === id ? { ...j, ...over } : j)); } };
  const installs = startInstalls({
    agentd: { json: async (method: string, path: string, json?: unknown) => {
      if (method === 'POST') sent.push([path.slice('/components/'.length), ...Object.values(json ?? {})].join(' '));
      const { id } = (json ?? {}) as { id: string }, running = body.jobs.some((j) => j.id === id && j.state === 'downloading');
      if (path === '/components/cancel' && !running) return { status: 404, body: {} };
      if (path === '/components/install' || path === '/components/cancel') body.jobs = body.jobs.filter((j) => j.id !== id);
      if (path === '/components/install') body.jobs.push({ ...json as { id: string; version: string }, op: 'install', state: 'downloading', fraction: 0.4, reason: null });
      return { status: path === '/components/install' ? 202 : 200, body: body as unknown as Record<string, unknown> };
    } } as unknown as AgentdApi,
    used: () => used, saved: () => disk.config, save: (values) => { sent.push(`save ${JSON.stringify(values)}`); Object.assign(disk.config, values); },
    wishes: { read: () => structuredClone(disk.wishes), write: (wishes) => { disk.wishes = structuredClone(wishes); } }, log: () => {},
    wait: async () => { await new Promise((r) => setImmediate(r)); poll(); }, changed: (list) => { state.shown = list; }, restart: () => { sent.push('restart'); },
  });
  return { ...state, state, run: () => installs.run(() => state.live), installs,
    /** Until no download is followed. */
    settled: async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); } };
}

test('what is on and not in the app is downloaded, and the backend starts again once with all of it', async () => {
  const polls = [() => t.job('voice.gsv', { state: 'done' }), () => t.job('props.cardtable', { state: 'done' })];
  const t = app([offer('voice.gsv', '1.9.0'), offer('voice.gsv', '1.10.0'), offer('props.cardtable', '1.0.0')], () => {
    assert.equal((t.state.shown['props.cardtable'] as WireComponentJob).fraction, 0.4);
    polls.shift()!();
  });
  await t.run();
  assert.deepEqual(t.sent, ['install voice.gsv 1.10.0', 'install props.cardtable 1.0.0', 'restart']);
  t.used.push({ id: 'voice.gsv', version: '1.10.0' }, { id: 'props.cardtable', version: '1.0.0' });
  await t.run();
  assert.deepEqual([t.state.shown, t.sent.length], [{}, 3]);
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
  t.installs.told();
  assert.deepEqual(t.state.shown, {});
});

test('a stored copy the app cannot launch with is not downloaded over and over', async () => {
  const t = app([offer('voice.gsv', '1.0.0')], () => {});
  t.body.store.installed.push(...['voice.gsv', 'props.cardtable'].map((id) => ({ id, version: '1.0.0', bytes: 1, files: 1, platform: 'macos-arm64', broken: null })));
  await t.run();
  assert.deepEqual(t.sent, []);
});

const BREEZE = { 'plugins.voice': true, voice_provider: 'breeze_cpp' };
const both = [offer('voice.gsv', '1.0.0'), offer('props.cardtable', '1.0.0')];

test('an app quit during a download goes on with it at the next start, and the chosen engine is saved then', async () => {
  const disk = { wishes: {} as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const first = app(both, () => { first.state.live = false; }, disk);
  await first.run();
  first.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  await first.settled();
  assert.deepEqual([first.sent, disk.config.voice_provider], [['install voice.gsv 1.0.0'], 'breeze_cpp']);
  const next = app(both, () => next.job('voice.gsv', { state: 'done' }), disk);
  await next.run();
  assert.deepEqual(next.sent, ['install voice.gsv 1.0.0', 'save {"voice_provider":"gsv_cpp"}', 'restart']);
  assert.deepEqual(disk, { wishes: {}, config: { ...BREEZE, voice_provider: 'gsv_cpp' } });
});

test('a canceled download saves nothing and does not come back; two installs save both choices and restart once', async () => {
  const disk = { wishes: {} as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const polls = [() => t.job('props.cardtable', { state: 'done' }), () => t.job('voice.gsv', { state: 'done' })];
  const t = app(both, () => polls.shift()?.(), disk);
  await t.run();
  t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  await new Promise((r) => setImmediate(r));
  assert.equal(await t.installs.cancel('voice.gsv'), true);
  await t.settled();
  assert.deepEqual([disk.wishes, t.state.shown, disk.config.voice_provider], [{}, {}, 'breeze_cpp']);
  polls.splice(0, 2, () => t.job('props.cardtable', { state: 'done' }), () => t.job('voice.gsv', { state: 'done' }));
  t.sent.length = 0;
  t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  t.installs.install('props.cardtable', { 'plugins.card_game': true });
  await t.settled();
  assert.deepEqual(t.sent, ['install voice.gsv 1.0.0', 'install props.cardtable 1.0.0', 'save {"voice_provider":"gsv_cpp","plugins.card_game":true}', 'restart']);
});

test('a removed component restarts the backend once and is not downloaded again under the choice that used it', async () => {
  const t = app(both, () => {}, { wishes: {}, config: { 'plugins.card_game': true } });
  t.used.push({ id: 'props.cardtable', version: '1.0.0' });
  await t.run();
  assert.equal(await t.installs.remove('props.cardtable'), true);
  t.used.length = 0;
  await t.run();
  assert.deepEqual(t.sent, ['remove props.cardtable', 'restart']);
  t.used.push({ id: 'props.cardtable', version: '1.0.0' });
  t.sent.length = 0;
  t.installs.install('voice.gsv', {});
  await t.installs.remove('props.cardtable');
  assert.deepEqual(t.sent.includes('restart'), false);
  t.job('voice.gsv', { state: 'done' });
  await t.settled();
  assert.deepEqual(t.sent.filter((x) => x === 'restart'), ['restart']);
});
