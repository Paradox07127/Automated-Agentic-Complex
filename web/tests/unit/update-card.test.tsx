import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ChainLinks } from '../../src/bridge';
import type { CharacterBindingResponse } from '../../src/bridge/agentd-routes.generated';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { MockRoute } from '../../src/mock/types';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { FakeAudio, played } from './fakeAudio';
import { mountPage } from './mountPage';
import { pluginsReset, setPlugins } from './plugins';

let bridge: AgenticComplexBridge;
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(pack: string, routes: MockRoute[] = []) {
  window.location.hash = `#/character?still=1&pack=${pack}`;
  window.agenticComplex = bridge = createFakeBridge({ surface: 'main', still: true, routes });
  const { router } = mountPage(CharacterPage, `/?still=1&pack=${pack}`, { toasts: true });
  setNavRouter(router);
  return screen.findByRole('region', { name: '祀 已更新到 1.2.105' });
}
const click = (el: Element) => act(async () => void fireEvent.click(el));
const row = (card: HTMLElement, name: RegExp) => within(card).getByText(name).closest('li')!;
const key = (at: HTMLElement, name: string) => within(at).getByRole('button', { name });
/** The bodies the page sent to `path`. */
const sent = (path: RegExp) => vi.mocked(bridge.agentd.request).mock.calls.filter(([method, to]) => method === 'PUT' && path.test(to)).map(([, , body]) => body);

it('says an update that touches nothing of the user in its first lines alone, and is closed for good', async () => {
  const card = await mount('small');
  expect(card.querySelector('p')!.textContent).toBe('修正了一些动作和显示。你的设定都留着。');
  expect(within(card).queryByRole('list')).toBeNull();
  const undo = vi.spyOn(bridge.character, 'undo').mockResolvedValue({ ok: true });
  await click(key(card, '退回 1.2.104'));
  expect(undo).toHaveBeenCalledWith('fake');
  await click(key(await screen.findByRole('region', { name: '祀 已更新到 1.2.105' }), '知道了'));
  await waitFor(() => expect(document.querySelector('[data-update-card]')).toBeNull());
});

it("puts the new version's in place of the user's by dropping the user's own, through the saves those settings have", async () => {
  const card = await mount('updated');
  const { avatar } = bridge;
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides: { relationship: '同事', tone_rules: ['句子短一点。'], temper: { joy: 0.7, likes: { tea: 1.2 } } } } });
  vi.spyOn(bridge.agentd, 'request');
  vi.spyOn(avatar.motionOverrides, 'get').mockResolvedValue({ pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }, { clip: 'wave_a', weight: 1 }], 'session.thinking': [{ clip: 'think_a', weight: 0.5 }, { clip: 'wave_a', weight: 1 }],
    'user.greet': [{ clip: 'wave_a', weight: 1 }, { clip: 'pat_a', weight: 2 }] }, blend_in: {} });
  const weights = vi.spyOn(avatar.motionOverrides, 'set').mockResolvedValue({ adjusted: [] });
  expect(row(card, /· 点头$/).textContent).toContain('你：很常见　新版：平常');
  await click(key(row(card, /· 点头$/), '用新版的'));
  expect(weights.mock.lastCall![2].pools['session.done']).toEqual([{ clip: 'wave_a', weight: 1 }, { clip: 'pat_a', weight: 1 }]);

  await waitFor(() => expect(key(card, '全部不要')).toHaveProperty('disabled', false));
  await click(key(row(card, /· 小幅挥手$/), '不要'));
  expect(weights.mock.lastCall![2].pools['user.greet']).toEqual([{ clip: 'pat_a', weight: 2 }]);

  await waitFor(() => expect(key(card, '全部用新版的')).toHaveProperty('disabled', false));
  const chain = vi.spyOn(avatar.motionChain, 'apply').mockResolvedValue({});
  await click(key(card, '全部用新版的'));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(1));
  expect(weights.mock.lastCall![2].pools['session.thinking']).toEqual([{ clip: 'wave_a', weight: 1 }]);
  expect(chain.mock.lastCall![0]).toMatchObject({ character: 'si', package_key: 'si@1.2.105#0', edits: [] });
  expect(new Set(weights.mock.calls.map(([, key]) => key))).toEqual(new Set(['si@1.2.105#0']));
  expect(sent(/binding$/)).toEqual([{ persona: { overrides: { relationship: '同事', temper: { likes: { tea: 1.2 } } } } }]);
  expect(sent(/voice\/breeze$/)[0]).toMatchObject({ tuning: { reference_id: null, emotion_references: {} } });
});

/** Her links as agentd keeps them, and a voice save that fails while `lost`. */
function keeps(links: ChainLinks) {
  const held = { links, lost: false };
  vi.spyOn(bridge.avatar.motionChain, 'apply').mockImplementation(async (p) => (held.links = p.links!));
  const request = bridge.agentd.request;
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (held.lost && method === 'PUT' && /voice\/breeze$/.test(path)) throw new Error('lost');
    // What the renderer plays by leaves out a link to a motion she lacks for now and one the user cleared.
    return path.startsWith('/behavior/motion_edits') ? Promise.resolve({ status: 200, body: { links: { think_a: { hold_seconds: 3 } }, chain_links: held.links } }) : (request as (...args: unknown[]) => unknown)(method, path, body);
  }) as never);
  return held;
}
const persona = async () => ((await bridge.agentd.request('GET', '/characters/si/binding')).body as CharacterBindingResponse).persona.overrides;
const idle = (card: HTMLElement) => waitFor(() => expect(key(card, '全部用新版的')).toHaveProperty('disabled', false));
const undo = async () => click(await screen.findByRole('button', { name: '撤销' }));

it("gives the user's own back when the last change is undone, one that failed halfway too", async () => {
  const card = await mount('updated');
  const { motionOverrides } = bridge.avatar;
  const overrides = { relationship: '同事', tone_rules: ['句子短一点。'], temper: { joy: 0.7 } };
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides } });
  const over = { pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }], 'session.thinking': [{ clip: 'think_a', weight: 0.5 }] }, blend_in: {} };
  await motionOverrides.set('si', 'si@1.2.105#0', over);
  const links = { think_a: { hold_seconds: 3 }, ponder_start: { next: 'wave_a', exit: null }, gone_a: { next: 'think_a' } };
  const held = keeps(links);

  await click(key(card, '全部用新版的'));
  await idle(card);
  expect(held.links).toEqual({ think_a: links.think_a, ponder_start: { exit: null }, gone_a: links.gone_a });
  await undo();
  await idle(card);
  expect({ over: await motionOverrides.get('si'), links: held.links, persona: await persona() }).toEqual({ over, links, persona: overrides });

  held.lost = true;
  await click(key(card, '全部用新版的'));
  await idle(card);
  expect(await persona()).toEqual({ relationship: '同事' });
  await undo();
  await idle(card);
  expect({ over: await motionOverrides.get('si'), links: held.links, persona: await persona() }).toEqual({ over, links, persona: overrides });
});

it('keeps what the user changed after a save when that save is undone', async () => {
  const card = await mount('updated');
  const { motionOverrides } = bridge.avatar;
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides: { relationship: '同事', tone_rules: ['句子短一点。'], temper: { joy: 0.7 } } } });
  await bridge.agentd.request('PUT', '/characters/si/voice/breeze', { tuning: { reference_id: 'reference-2', emotion_references: { happy: 'reference-1' } } });
  await motionOverrides.set('si', 'si@1.2.105#0', { pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }], 'session.thinking': [{ clip: 'think_a', weight: 0.5 }], 'user.greet': [{ clip: 'pat_a', weight: 2 }] }, blend_in: {} });
  const held = keeps({ ponder_start: { next: 'wave_a' } });
  await click(key(card, '全部用新版的'));
  await idle(card);

  await motionOverrides.set('si', 'si@1.2.105#0', { pools: { 'session.done': [{ clip: 'pat_a', weight: 1 }, { clip: 'wave_a', weight: 3 }], 'session.thinking': [{ clip: 'think_a', weight: 7 }] }, blend_in: { wave_a: 0.4 } });
  held.links = { think_a: { hold_seconds: 9 } };
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides: { relationship: '朋友', temper: { hurt: 0.5 } } } });
  await bridge.agentd.request('PUT', '/characters/si/voice/breeze', { tuning: { reference_id: 'reference-3', temperature: 0.6 } });
  await undo();
  await idle(card);
  expect(await motionOverrides.get('si')).toEqual({ pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }, { clip: 'wave_a', weight: 3 }], 'session.thinking': [{ clip: 'think_a', weight: 7 }] }, blend_in: { wave_a: 0.4 } });
  expect(held.links).toEqual({ think_a: { hold_seconds: 9 }, ponder_start: { next: 'wave_a' } });
  expect(await persona()).toEqual({ relationship: '朋友', tone_rules: ['句子短一点。'], temper: { hurt: 0.5, joy: 0.7 } });
  expect(sent(/voice\/breeze$/).at(-1)).toMatchObject({ tuning: { reference_id: 'reference-3', temperature: 0.6, emotion_references: { happy: 'reference-1' } } });
});

it('takes back every part of a save that it can, and offers the rest again', async () => {
  const card = await mount('updated');
  const { motionOverrides } = bridge.avatar;
  const overrides = { tone_rules: ['句子短一点。'], temper: { joy: 0.7 } };
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides } });
  const over = { pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }], 'session.thinking': [{ clip: 'think_a', weight: 0.5 }] }, blend_in: {} };
  await motionOverrides.set('si', 'si@1.2.105#0', over);
  keeps({ ponder_start: { next: 'wave_a' } });
  await click(key(card, '全部用新版的'));
  await idle(card);
  vi.spyOn(motionOverrides, 'get').mockRejectedValueOnce(new Error('lost'));
  await undo();
  await idle(card);
  expect(await persona()).toEqual(overrides);
  const saves = sent(/binding$/).length;
  await undo();
  await idle(card);
  expect(await motionOverrides.get('si')).toEqual(over);
  expect(sent(/binding$/)).toHaveLength(saves);
});

it("leaves a motion out of her package's own list where the user has none of theirs any more", async () => {
  const scene = { key: 'session.thinking', kind: 'event', posture: 'stand', group: 'session.thinking' };
  const update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], both: [],
    added: [{ kind: 'motion', scene, clip: 'think_a', name: '思考', play: ['think_a'] }] };
  const card = await mount('small', [{ method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update } }) }]);
  await click(key(row(card, /· 思考$/), '不要'));
  await waitFor(async () => expect((await bridge.avatar.motionOverrides.get('si')).pools).toEqual({ 'session.thinking': [{ clip: 'ponder_start', weight: 2 }] }));
});

it('says so when she does not play the motion taken, and still takes it back', async () => {
  const card = await mount('updated');
  const { motionOverrides } = bridge.avatar;
  await motionOverrides.set('si', 'si@1.2.105#0', { pools: { 'session.done': [{ clip: 'pat_a', weight: 4 }] }, blend_in: {} });
  const reply = vi.spyOn(motionOverrides, 'set').mockResolvedValueOnce({ adjusted: [
    { kind: 'pool', key: 'session.done', clip: 'other', reason: 'no_return' }, { kind: 'pool', key: 'session.done', clip: 'pat_a', reason: 'unknown_clip' }] });
  await click(key(row(card, /· 点头$/), '用新版的'));
  await screen.findByText(/^「点头」加到「.+」里不会播：她没有这个动作$/);
  expect(screen.queryByText('已换成新版的')).toBeNull();
  await idle(card);
  reply.mockResolvedValueOnce({ adjusted: [{ kind: 'pool', key: 'session.done', reason: 'unknown_pool' }] });
  await undo();
  await screen.findByText('没有生效：角色包里没有这个触发，或者它不能改');
});

it('reads the motions of the table again after a save', async () => {
  const card = await mount('updated');
  const actions = vi.spyOn(bridge.avatar, 'actions');
  await click(key(row(card, /· 点头$/), '用新版的'));
  await waitFor(() => expect(actions).toHaveBeenCalled());
});

it('offers no listening while the voice feature is off, and stops what plays or is still being read', async () => {
  vi.stubGlobal('AudioContext', FakeAudio);
  played.length = 0;
  const reads: Array<(ok: boolean) => void> = [];
  const update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], added: [],
    both: [{ kind: 'voice', service: 'breeze_cpp', use: '', mine: 'reference-2', theirs: 'reference-1' }] };
  const card = await mount('small', [
    { method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update } }) },
    { method: 'GET', path: '/voice/reference', handler: () => new Promise((resolve) =>
      reads.push((ok) => resolve(ok ? { status: 200, body: { pcm_base64: 'AAAA', sample_rate: 32000 } } : { status: 500, body: { error: 'internal' } }))) },
  ]);
  const listen = () => key(row(card, /^平时$/), '你的');
  const answer = (ok: boolean) => act(async () => {
    reads.at(-1)!(ok);
    await new Promise((r) => setTimeout(r, 50));
  });
  const voice = (on: boolean) => act(() => setPlugins({ 'plugins.voice': on }));
  expect(listen().getAttribute('aria-disabled')).toBeNull();
  await click(listen());
  await waitFor(() => expect(reads).toHaveLength(1));
  await answer(true);
  await waitFor(() => expect(played).toHaveLength(1));
  voice(false);
  expect(listen().getAttribute('aria-disabled')).toBe('true');
  expect(played[0]!.source.stopped).toBe(true);
  for (const ok of [true, false]) {
    voice(true);
    const asked = reads.length;
    await click(listen());
    await waitFor(() => expect(reads).toHaveLength(asked + 1));
    voice(false);
    await answer(ok);
    expect(played).toHaveLength(1);
    expect(screen.queryByText(/未完成/)).toBeNull();
  }
});

it('stays closed when a read of the card from before comes late', async () => {
  let closed = false;
  const update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], added: [], both: [] };
  const card = await mount('small', [
    { method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update: closed ? null : update } }) },
    { method: 'DELETE', path: '/characters/:character_id/update', handler: () => ((closed = true), { status: 200, body: { ok: true } }) },
  ]);
  let answer!: (reply: unknown) => void;
  const late = new Promise((resolve) => (answer = resolve));
  const request = bridge.agentd.request;
  const held = vi.fn(() => late);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
    method === 'GET' && /\/update$/.test(path) && held.mock.calls.length === 0 ? held() : (request as (...args: unknown[]) => unknown)(method, path, body)) as never);
  act(() => void window.dispatchEvent(new Event('visibilitychange')));
  await waitFor(() => expect(held).toHaveBeenCalled());
  await click(key(card, '知道了'));
  await waitFor(() => expect(document.querySelector('[data-update-card]')).toBeNull());
  await act(async () => {
    answer({ status: 200, body: { update } });
    await new Promise((shown) => setTimeout(shown, 20)); // the query client tells its readers in a later task
  });
  expect(document.querySelector('[data-update-card]')).toBeNull();
});

it('names the new recording as the choice when the user has recordings of their own, which would speak without one', async () => {
  const update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], added: [],
    both: [{ kind: 'voice', service: 'breeze_cpp', use: '', mine: 'user-1', theirs: 'reference-1' }, { kind: 'voice', service: 'breeze_cpp', use: 'happy', mine: 'user-1', theirs: 'reference-2' }] };
  const card = await mount('small', [{ method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update } }) }]);
  await bridge.agentd.request('POST', '/characters/si/voice/references', { pcm_base64: btoa('0000'), name: '我录的', text: '你好', language: 'zh', base: true, emotions: [] });
  vi.spyOn(bridge.agentd, 'request');
  await click(key(row(card, /^平时$/), '用新版的'));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(1));
  await waitFor(() => expect(key(card, '全部用新版的')).toHaveProperty('disabled', false));
  await click(key(row(card, /^开心$/), '用新版的'));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(2));
  expect(sent(/voice\/breeze$/)).toMatchObject([{ tuning: { reference_id: 'reference-1' } }, { tuning: { reference_id: 'reference-1', emotion_references: { happy: 'reference-2' } } }]);
});

it('closes the card it shows, and shows the one of an update that came since', async () => {
  let version = '1.2.105';
  const update = { from: '1.2.104', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], added: [], both: [] };
  const closed = vi.fn();
  const card = await mount('small', [
    { method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update: { ...update, version } } }) },
    { method: 'DELETE', path: '/characters/:character_id/update', handler: ({ query }) => (closed(query.get('version')), { status: 200, body: { ok: true } }) },
  ]);
  version = '1.2.106';
  await click(key(card, '知道了'));
  const next = await screen.findByRole('region', { name: '祀 已更新到 1.2.106' });
  expect(closed.mock.calls).toEqual([['1.2.105']]);
  await waitFor(() => expect(key(next, '知道了')).toHaveProperty('disabled', false));
});

it("takes the package's recording back in the service whose own choice it is", async () => {
  const update = { from: '1.2.104', version: '1.2.105', package_key: 'si@1.2.105#0', motions: 0, scenes: 0, persona: false, gone: [], added: [],
    both: [{ kind: 'voice', service: 'gsv_cpp', use: '', mine: 'calm', theirs: 'bright' }] };
  const card = await mount('small', [{ method: 'GET', path: '/characters/:character_id/update', handler: () => ({ status: 200, body: { update } }) }]);
  await bridge.agentd.request('PUT', '/characters/si/voice', { tuning: { reference_id: 'calm', loudness_db: 2 } });
  vi.spyOn(bridge.agentd, 'request');
  await click(key(row(card, /^平时$/), '用新版的'));
  await waitFor(() => expect(sent(/\/voice$/)).toHaveLength(1));
  expect(sent(/\/voice$/)[0]).toMatchObject({ tuning: { reference_id: null, loudness_db: 2 } });
  expect(sent(/voice\/breeze$/)).toEqual([]);
});

it('names a trigger the version lacks, and of the outfits it lacks the one she wore', async () => {
  const card = await mount('updated');
  expect(row(card, /^空闲 · 低落时$/).textContent).toContain('你的编排先留着');
  expect(row(card, /^满潜$/).textContent).toContain('先换成默认的');
  expect(within(card).queryByText('冬装')).toBeNull();
});

it('plays a motion whole in the preview and sets the two texts one over the other', async () => {
  const card = await mount('updated');
  const play = vi.spyOn(bridge.avatar.preview, 'sequence').mockResolvedValue(true);
  await click(key(row(card, /· 点头$/), '看一遍「点头」'));
  expect(play).toHaveBeenCalledWith({ clips: ['pat_a'], blend_s: [] });
  await click(key(row(card, /^说话风格$/), '对照'));
  const [mine, theirs] = [...row(card, /^说话风格$/).querySelectorAll('dd')].map((d) => d.textContent);
  expect(mine).toBe('句子短一点。多开点玩笑。');
  expect(theirs).toContain('不写括号里的动作旁白');
});

