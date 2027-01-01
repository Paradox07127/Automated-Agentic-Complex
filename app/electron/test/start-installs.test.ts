// The component downloads (src/common/start-installs.ts), with the main window never opened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentdApi } from '../src/common/c6.ts';
import { type InstallWishes, startInstalls } from '../src/common/start-installs.ts';
import type { SettingValue } from '../src/common/settings.ts';
import type { StartInstalls, WireComponentEntry, WireComponentJob, WireComponents } from '../../../protocol/ui-bridge/components.mts';

const offer = (id: string, version: string) => ({ id, version, installable: true, revoked: null }) as WireComponentEntry;

/** agentd's store and the shell; `poll` runs between two reads of the jobs. */
function app(available: WireComponentEntry[], poll: () => void, disk: { wishes: InstallWishes; config: Record<string, SettingValue> } = { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp', 'plugins.card_game': true } }) {
  const sent: string[] = [], used: { id: string }[] = [];
  const body: WireComponents = { store: { installed: [] }, index: { state: 'ready', reason: null, at: null, url_set: true }, available, jobs: [] };
  const tell = (id: string, changed: boolean) =>
    installs.ended(JSON.stringify({ seq: 1, id, changed }));
  const state = { body, sent, used, live: true, failReads: [] as string[], shown: {} as StartInstalls, installed: [] as string[], again: [] as string[], tell,
    job: (id: string, over: Partial<WireComponentJob>) => {
      body.jobs = body.jobs.map((j) => (j.id === id ? { ...j, ...over } : j));
      if (over.state) tell(id, over.state === 'done');
    } };
  const installs = startInstalls({
    agentd: { json: async (method: string, path: string, json?: unknown) => {
      if (state.failReads[0] === path) {
        state.failReads.shift();
        return { status: 500, body: { error: 'internal_error' } };
      }
      if (method === 'POST') sent.push([path.slice('/components/'.length), ...Object.values(json ?? {})].join(' '));
      const { id } = (json ?? {}) as { id: string }, running = body.jobs.some((j) => j.id === id && j.state === 'downloading');
      if (path === '/components/cancel' && !running) return { status: 404, body: {} };
      if (path === '/components/install' || path === '/components/cancel') body.jobs = body.jobs.filter((j) => j.id !== id);
      if (path === '/components/install') body.jobs.push({ ...json as { id: string; version: string }, state: 'downloading', fraction: 0.4, bytes: 300, reason: null });
      if (path === '/components/remove') setImmediate(() => tell(id, true));
      return { status: path === '/components/install' ? 202 : 200, body: body as unknown as Record<string, unknown> };
    } } as unknown as AgentdApi,
    used: () => used, saved: () => disk.config, save: (values) => { sent.push(`save ${JSON.stringify(values)}`); Object.assign(disk.config, values); },
    wishes: { read: () => structuredClone(disk.wishes), write: (wishes) => { disk.wishes = structuredClone(wishes); } }, log: () => {},
    wait: async () => { await new Promise((r) => setImmediate(r)); poll(); }, changed: (list) => { state.shown = list; state.again.push(...state.installed.filter((id) => list[id]?.state === 'downloading')); }, installed: (ids) => { state.installed.push(...ids); }, recompose: (keys) => { sent.push(['recompose', ...keys].join(' ')); }, restart: (what) => { sent.push(`restart ${what.join()}`); },
  });
  return { ...state, state, run: () => installs.run(() => state.live), installs,
    /** Until no download is followed. */
    settled: async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); } };
}

test('what is on and not in the app is downloaded; the backend starts again for the voice and goes on under the card table', async () => {
  const polls = [() => t.job('voice.gsv', { state: 'done' }), () => t.job('props.cardtable', { state: 'done' })];
  const t = app([offer('voice.gsv', '1.9.0'), offer('voice.gsv', '1.10.0'), offer('props.cardtable', '1.1.0')], () => {
    assert.equal((t.state.shown['props.cardtable'] as WireComponentJob).fraction, 0.4);
    polls.shift()!();
  });
  await t.run();
  assert.deepEqual(t.sent, ['install voice.gsv 1.10.0', 'install props.cardtable 1.1.0', 'restart voice.gsv', 'recompose']);
  assert.deepEqual(t.state.shown, { 'voice.gsv': { id: 'voice.gsv', version: '1.10.0', state: 'installing', fraction: null, bytes: null, reason: null } });
  t.used.push({ id: 'voice.gsv' }, { id: 'props.cardtable' });
  await t.run();
  assert.deepEqual([t.state.shown, t.sent.length], [{}, 4]);
});

test('a restart of the backend under a download begins it again; a canceled one stays canceled, a failed one says why until a window showed it', async () => {
  const polls = [() => { t.state.live = false; }, () => { t.body.jobs = t.body.jobs.filter((j) => j.id !== 'voice.gsv'); }, () => t.job('props.cardtable', { state: 'failed', reason: 'sha256' })];
  const t = app([offer('voice.gsv', '1.0.0'), offer('props.cardtable', '1.1.0')], () => polls.shift()!());
  await t.run();
  Object.assign(t.state, { live: true });
  t.body.jobs = [];
  await t.run();
  await t.run();
  assert.deepEqual(t.sent, [0, 1].flatMap(() => ['install voice.gsv 1.0.0', 'install props.cardtable 1.1.0']));
  assert.deepEqual(Object.entries(t.state.shown).map(([id, at]) => [id, at.reason]), [['props.cardtable', 'sha256']]);
  t.installs.told();
  assert.deepEqual(t.state.shown, {});
});

const stored = (id: string, version: string) => ({ id, version, bytes: 1, platform: 'macos-arm64', broken: null });

test('a stored copy the app cannot launch with is downloaded again only as another version', async () => {
  for (const [version, sent] of [['1.0.0', []], ['1.0.1', ['install voice.gsv 1.0.1', 'restart voice.gsv']], ['0.9.0', ['install voice.gsv 0.9.0', 'restart voice.gsv']]] as const) {
    const t = app([offer('voice.gsv', version), offer('props.cardtable', '1.1.0')], () => t.job('voice.gsv', { state: 'done' }));
    t.body.store.installed.push(stored('voice.gsv', '1.0.0'), stored('props.cardtable', '1.1.0'));
    await t.run();
    assert.deepEqual(t.sent, sent);
  }
});

test('an engine older than the app runs with is neither downloaded nor started for, and what is missing is told', async () => {
  const old = [offer('voice.gsv', '0.1.5'), offer('props.cardtable', '1.1.0')];
  for (const installed of [[], [stored('voice.gsv', '0.1.5')]]) {
    const t = app(old, () => {}, { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp' } });
    t.body.store.installed.push(...installed);
    await t.run();
    t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
    await t.settled();
    assert.deepEqual([t.sent, t.state.shown], [['refresh', 'refresh'], { 'voice.gsv': { ...t.body.index, state: 'failed', reason: 'needs_app' } }]);
  }
  const t = app([...old, offer('voice.gsv', '0.1.6')], () => t.job('voice.gsv', { state: 'done' }), { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp' } });
  t.body.store.installed.push(stored('voice.gsv', '0.1.5'));
  await t.run();
  assert.deepEqual(t.sent, ['install voice.gsv 0.1.6', 'restart voice.gsv']);
});

test('what is on and could not be read without a network is downloaded once it is back, also over a copy that does not fit', async () => {
  for (const installed of [[], [stored('voice.gsv', '0.9.0')]]) {
    let reads = 0;
    const t = app([], () => {
      if (++reads === 1) {
        assert.equal((t.state.shown['voice.gsv'] as WireComponents['index']).reason, 'fetch');
        Object.assign(t.body.index, { state: 'ready', reason: null });
        t.body.available.push(offer('voice.gsv', '1.0.0'));
      } else t.job('voice.gsv', { state: 'done' });
    }, { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp' } });
    t.body.store.installed.push(...installed);
    Object.assign(t.body.index, { state: 'failed', reason: 'fetch' });
    await t.run();
    assert.deepEqual(t.sent, ['refresh', 'install voice.gsv 1.0.0', 'restart voice.gsv']);
  }
});

const BREEZE = { 'plugins.voice': true, voice_provider: 'breeze_cpp' };
const both = [offer('voice.gsv', '1.0.0'), offer('props.cardtable', '1.1.0')];

test('a package only another version of the app can run is not downloaded, and what was chosen says so', async () => {
  const later = { ...offer('voice.gsv', '2.0.0'), installable: false, needs_app: true }, withdrawn = { ...offer('voice.gsv', '1.5.0'), installable: false, revoked: 'broken build' };
  for (const [available, reason] of [[[later], 'needs_app'], [[later, withdrawn], 'revoked:broken build']] as const) {
    for (const installed of [[], [stored('voice.gsv', '1.0.0')]]) {
      const t = app([...available], () => {}, { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp' } });
      t.body.store.installed.push(...installed);
      await t.run();
      assert.deepEqual([t.sent, t.state.shown['voice.gsv']?.reason], [['refresh'], reason]);
    }
  }
});

test('an app quit during a download goes on with it at the next start, and the chosen engine is saved then', async () => {
  const disk = { wishes: {} as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const first = app(both, () => { first.state.live = false; }, disk);
  await first.run();
  first.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  await first.settled();
  assert.deepEqual([first.sent, disk.config.voice_provider], [['install voice.gsv 1.0.0'], 'breeze_cpp']);
  const next = app(both, () => next.job('voice.gsv', { state: 'done' }), disk);
  await next.run();
  assert.deepEqual(next.sent, ['install voice.gsv 1.0.0', 'save {"voice_provider":"gsv_cpp"}', 'restart voice.gsv,voiceProvider']);
  assert.deepEqual(disk, { wishes: {}, config: { ...BREEZE, voice_provider: 'gsv_cpp' } });
});

test('a choice whose engine was in place when the app quit is saved at the next start', async () => {
  const disk = { wishes: { 'voice.gsv': { voice_provider: 'gsv_cpp' } } as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const t = app(both, () => {}, disk);
  t.body.store.installed.push({ id: 'voice.gsv', version: '1.0.0', bytes: 1, platform: 'macos-arm64', broken: null });
  await t.run();
  assert.deepEqual([t.sent, disk.wishes], [['save {"voice_provider":"gsv_cpp"}', 'restart voice.gsv,voiceProvider'], {}]);
});

test('a value saved while its download runs is not overwritten once the download is there', async () => {
  const disk = { wishes: {} as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const t = app(both, () => { if (disk.config.voice_provider === 'openai_api') t.job('voice.gsv', { state: 'done' }); }, disk);
  await t.run();
  t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp', 'plugins.voice': true });
  await new Promise((r) => setImmediate(r));
  t.installs.chosen(['voice_provider']);
  assert.deepEqual(disk.wishes, { 'voice.gsv': { 'plugins.voice': true } });
  disk.config.voice_provider = 'openai_api';
  await t.settled();
  assert.deepEqual([t.sent, disk.config.voice_provider], [['install voice.gsv 1.0.0', 'save {"plugins.voice":true}', 'restart voice.gsv,plugins.voice'], 'openai_api']);
});

test('polling finishes installs through a feed gap, once even if the events arrive later', async () => {
  const disk = { wishes: { 'voice.gsv': { voice_provider: 'gsv_cpp' }, 'props.cardtable': { 'plugins.card_game': true } } as InstallWishes,
    config: { ...BREEZE } as Record<string, SettingValue> };
  const t = app(both, () => {
    const job = t.body.jobs.find((j) => j.state === 'downloading')!;
    if (job.id === 'voice.gsv') {
      disk.config.voice_provider = 'openai_api';
      t.installs.chosen(['voice_provider']);
    }
    t.body.store.installed.push(stored(job.id, job.version));
    job.state = 'done';
  }, disk);
  await t.run();
  assert.deepEqual(disk, { wishes: {}, config: { ...BREEZE, voice_provider: 'openai_api', 'plugins.card_game': true } });
  assert.equal(t.state.shown['props.cardtable'], undefined);
  for (const job of t.body.jobs) t.tell(job.id, true);
  assert.deepEqual(t.sent.filter((s) => s.startsWith('restart')), ['restart voice.gsv']);
  assert.deepEqual(t.sent.filter((s) => s.startsWith('recompose')), ['recompose plugins.card_game']);
});

test('an event lost for good does not hide a later change of the same component', async () => {
  const id = 'voice.gsv';
  for (const change of ['new backend', 'new request', 'remove']) {
    let first = true;
    const t = app(both, () => {
      if (first) {
        t.body.jobs[0]!.state = 'done';
        first = false;
      } else {
        t.job(id, { state: 'done' });
        t.state.live = false;
      }
    }, { wishes: { [id]: {} }, config: {} });
    await t.run();
    t.sent.length = 0;
    t.body.jobs = [];
    if (change === 'new backend') {
      await t.run();
      t.tell(id, true);
    } else if (change === 'new request') {
      t.body.available = [offer(id, '1.1.0')];
      t.installs.install(id, {});
    } else await t.installs.remove(id);
    await t.settled();
    assert.deepEqual(t.sent.filter((s) => s.startsWith('restart')), ['restart voice.gsv'], change);
  }
});

test('a failed catalog read or refresh leaves the choice pending until the installer recovers', async () => {
  const disk = { wishes: { 'props.cardtable': { 'plugins.card_game': true } }, config: {} };
  const t = app([], () => {
    if (t.failReads.length) return;
    if (!t.body.available.length) t.body.available.push(...both);
    else t.job('props.cardtable', { state: 'done' });
  }, disk);
  t.failReads.push('/components', '/components/refresh');
  await t.run();
  assert.deepEqual(disk, { wishes: {}, config: { 'plugins.card_game': true } });
});

test('a choice waits through a start without a network, and its download begins at the next start or once the network is back', async () => {
  const disk = { wishes: { 'voice.gsv': { voice_provider: 'gsv_cpp' } } as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const off = app([], () => { off.state.live = false; }, disk);
  Object.assign(off.body.index, { state: 'failed', reason: 'fetch' });
  await off.run();
  assert.deepEqual([off.sent, (off.state.shown['voice.gsv'] as WireComponents['index']).reason, disk.wishes], [['refresh'], 'fetch', { 'voice.gsv': { voice_provider: 'gsv_cpp' } }]);
  let reads = 0;
  const t = app([], () => {
    if (++reads === 1) {
      Object.assign(t.body.index, { state: 'ready', reason: null });
      t.body.available.push(...both);
    } else t.job('voice.gsv', { state: 'done' });
  }, disk);
  Object.assign(t.body.index, { state: 'failed', reason: 'fetch' });
  await t.run();
  assert.deepEqual([t.sent, disk.wishes], [['refresh', 'install voice.gsv 1.0.0', 'save {"voice_provider":"gsv_cpp"}', 'restart voice.gsv,voiceProvider'], {}]);
});

test('a card table already stored is used at once, and the voice beside it still waits for the network', async () => {
  const t = app([], () => {
    if (t.body.index.state === 'failed') {
      Object.assign(t.body.index, { state: 'ready', reason: null });
      t.body.available.push(...both);
    } else t.job('voice.gsv', { state: 'done' });
  }, { wishes: { 'voice.gsv': {}, 'props.cardtable': {} }, config: {} });
  Object.assign(t.body.index, { state: 'failed', reason: 'fetch' });
  t.body.store.installed.push({ id: 'props.cardtable', version: '1.1.0', broken: null } as WireComponents['store']['installed'][number]);
  await t.run();
  assert.deepEqual(t.sent, ['refresh', 'recompose', 'install voice.gsv 1.0.0', 'restart voice.gsv']);
});

test('a download asked for once the backend started again with nothing to download begins', async () => {
  const polls = [() => { t.job('voice.gsv', { state: 'done' }); t.state.live = false; }, () => t.job('props.cardtable', { state: 'done' })];
  const t = app(both, () => polls.shift()!(), { wishes: {}, config: { 'plugins.voice': true, voice_provider: 'gsv_cpp' } });
  await t.run();
  t.used.push({ id: 'voice.gsv' });
  t.state.live = true;
  await t.run();
  t.installs.install('props.cardtable', { 'plugins.card_game': true });
  await t.settled();
  assert.deepEqual(t.sent, ['install voice.gsv 1.0.0', 'restart voice.gsv', 'install props.cardtable 1.1.0',
    'save {"plugins.card_game":true}', 'recompose plugins.card_game']);
  assert.deepEqual(t.state.shown, {});
});

test('an engine the user chose away from without a network is not downloaded once it is back', async () => {
  const disk = { wishes: { 'voice.gsv': { voice_provider: 'gsv_cpp' }, 'props.cardtable': {} } as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const t = app([], () => { t.state.live = false; }, disk);
  Object.assign(t.body.index, { state: 'failed', reason: 'fetch' });
  await t.run();
  t.installs.chosen(['voice_provider']);
  assert.deepEqual(disk.wishes, { 'props.cardtable': {} });
  assert.equal(t.state.shown['voice.gsv'], undefined);
});

test('a canceled download saves nothing and does not come back; two installs save both choices', async () => {
  const disk = { wishes: {} as InstallWishes, config: { ...BREEZE } as Record<string, SettingValue> };
  const polls = [() => t.job('props.cardtable', { state: 'done' }), () => t.job('voice.gsv', { state: 'done' })];
  const t = app(both, () => polls.shift()?.(), disk);
  await t.run();
  t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  await new Promise((r) => setImmediate(r));
  assert.equal(await t.installs.cancel('voice.gsv'), true);
  await t.settled();
  assert.deepEqual([disk.wishes, t.state.shown, t.state.installed, disk.config.voice_provider], [{}, {}, ['props.cardtable'], 'breeze_cpp']);
  polls.splice(0, 2, () => t.job('props.cardtable', { state: 'done' }), () => t.job('voice.gsv', { state: 'done' }));
  t.sent.length = 0;
  t.installs.install('voice.gsv', { voice_provider: 'gsv_cpp' });
  t.installs.install('props.cardtable', { 'plugins.card_game': true });
  await t.settled();
  assert.deepEqual(t.sent, ['install voice.gsv 1.0.0', 'install props.cardtable 1.1.0', 'save {"plugins.card_game":true}', 'recompose plugins.card_game', 'save {"voice_provider":"gsv_cpp"}', 'restart voice.gsv,voiceProvider']);
});

test('a removed component is no longer used and not downloaded again under the choice that used it', async () => {
  const t = app(both, () => {}, { wishes: {}, config: { 'plugins.card_game': true } });
  t.used.push({ id: 'props.cardtable' });
  await t.run();
  assert.equal(await t.installs.remove('props.cardtable'), true);
  // The page reads the components again at this answer, which can come before agentd's event.
  assert.deepEqual(t.sent, ['remove props.cardtable', 'recompose']);
  t.used.length = 0;
  await t.settled();
  await t.run();
  assert.deepEqual(t.sent.filter((s) => s !== 'recompose'), ['remove props.cardtable']);
});

for (const id of ['service.motion', 'service.mocap']) {
  test(`${id}, which agentd starts when used, restarts nothing`, async () => {
    const t = app([offer(id, '1.3.0')], () => t.job(id, { state: 'done' }), { wishes: {}, config: {} });
    await t.run();
    t.installs.install(id, {});
    await t.settled();
    assert.deepEqual([t.sent, t.state.shown, t.state.again], [[`install ${id} 1.3.0`], {}, []]);
  });
  test(`the feature that waits for ${id} is turned on once it is installed, also when the app quit in between`, async () => {
    const on = { 'plugins.motion_capture': true };
    const t = app([offer(id, '1.3.0')], () => t.job(id, { state: 'done' }), { wishes: {}, config: {} });
    await t.run();
    t.installs.install(id, on);
    await t.settled();
    assert.deepEqual([t.sent, t.state.shown], [[`install ${id} 1.3.0`, `save ${JSON.stringify(on)}`, 'recompose plugins.motion_capture'], {}]);
    const later = app([offer(id, '1.3.0')], () => {}, { wishes: { [id]: on }, config: {} });
    later.body.store.installed.push(stored(id, '1.3.0'));
    await later.run();
    assert.deepEqual(later.sent, [`save ${JSON.stringify(on)}`, 'recompose plugins.motion_capture']);
  });
}

test('the motion model chosen with its download is used once that is installed, and agentd goes on', async () => {
  const t = app([offer('motion.hymotion', '1.0')], () => {
    assert.deepEqual(t.sent, ['install motion.hymotion 1.0']);
    t.job('motion.hymotion', { state: 'done' });
  }, { wishes: {}, config: {} });
  await t.run();
  t.installs.install('motion.hymotion', { motion_model: 'hymotion' });
  await t.settled();
  assert.deepEqual([t.sent, t.state.shown], [['install motion.hymotion 1.0', 'save {"motion_model":"hymotion"}', 'recompose motion_model'], {}]);
});
