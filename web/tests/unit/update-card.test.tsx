import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { MockRoute } from '../../src/mock/types';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { mountPage } from './mountPage';

let bridge: AgenticComplexBridge;
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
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
  expect(weights.mock.lastCall![1].pools['session.done']).toEqual([{ clip: 'wave_a', weight: 1 }, { clip: 'pat_a', weight: 1 }]);

  await waitFor(() => expect(key(card, '全部不要')).toHaveProperty('disabled', false));
  await click(key(row(card, /· 小幅挥手$/), '不要'));
  expect(weights.mock.lastCall![1].pools['user.greet']).toEqual([{ clip: 'pat_a', weight: 2 }]);

  await waitFor(() => expect(key(card, '全部用新版的')).toHaveProperty('disabled', false));
  const chain = vi.spyOn(avatar.motionChain, 'apply').mockResolvedValue({});
  await click(key(card, '全部用新版的'));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(1));
  expect(weights.mock.lastCall![1].pools['session.thinking']).toEqual([{ clip: 'wave_a', weight: 1 }]);
  expect(chain.mock.lastCall![0]).toMatchObject({ character: 'si', package_key: 'si@1.2.105#0', edits: [] });
  expect(sent(/binding$/)).toEqual([{ persona: { overrides: { relationship: '同事', temper: { likes: { tea: 1.2 } } } } }]);
  expect(sent(/voice\/breeze$/)[0]).toMatchObject({ tuning: { reference_id: null, emotion_references: {} } });
});

it("gives the user's own back when the last change is undone, one that failed halfway too", async () => {
  const card = await mount('updated');
  const { avatar } = bridge;
  const overrides = { relationship: '同事', tone_rules: ['句子短一点。'], temper: { joy: 0.7 } };
  await bridge.agentd.request('PUT', '/characters/si/binding', { persona: { overrides } });
  const pools = { 'session.done': [{ clip: 'pat_a', weight: 4 }] }, links = { think_a: { hold_seconds: 3 }, ponder_start: { next: 'wave_a', exit: null }, gone_a: { next: 'think_a' } };
  vi.spyOn(avatar.motionOverrides, 'get').mockResolvedValue({ pools, blend_in: {} });
  const weights = vi.spyOn(avatar.motionOverrides, 'set').mockResolvedValue({ adjusted: [] });
  const chain = vi.spyOn(avatar.motionChain, 'apply').mockResolvedValue({});
  const request = bridge.agentd.request;
  let lost = false;
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) => {
    if (lost && method === 'PUT' && /voice\/breeze$/.test(path)) throw new Error('lost');
    return path.startsWith('/behavior/motion_edits') ? Promise.resolve({ status: 200, body: { links: { think_a: { hold_seconds: 3 } }, chain_links: links } }) : (request as (...args: unknown[]) => unknown)(method, path, body);
  }) as never);

  await click(key(card, '全部用新版的'));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(1));
  // What the renderer plays by leaves out a link to a motion she lacks for now and one the user cleared.
  expect(chain.mock.lastCall![0].links).toEqual({ think_a: links.think_a, ponder_start: { exit: null }, gone_a: links.gone_a });
  await click(await screen.findByRole('button', { name: '撤销' }));
  await waitFor(() => expect(sent(/voice\/breeze$/)).toHaveLength(2));
  const given = { weights: weights.mock.lastCall![1], links: chain.mock.lastCall![0].links, persona: sent(/binding$/).at(-1) };
  expect(given).toEqual({ weights: { pools, blend_in: {} }, links, persona: { persona: { overrides } } });

  lost = true;
  await waitFor(() => expect(key(card, '全部用新版的')).toHaveProperty('disabled', false));
  await click(key(card, '全部用新版的'));
  await click(await screen.findByRole('button', { name: '撤销' }));
  await waitFor(() => expect(sent(/binding$/)).toHaveLength(4));
  expect(sent(/binding$/).at(-1)).toEqual({ persona: { overrides } });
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

