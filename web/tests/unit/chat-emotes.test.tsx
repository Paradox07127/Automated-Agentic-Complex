import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MockResponse, MockRoute } from '../../src/mock';
import { C1_TURNS } from '../../src/mock/fixtures/chatDemo';
import { C1 } from '../../src/mock/fixtures/ids';
import { box, chatBridge, live, mountChat, press, tab, type } from './chatPage';

const answer = { sounds: ['laugh_01'], intent: 'celebrate', emotion: 'happy' };
const EMOTES = ['一', '二', '三', '四', '五', '六', '七'].map((name, i) => ({ id: `e${i + 1}`, name: { 'zh-Hans': name, en: `E${i + 1}`, ja: name }, ...answer, icon: `icons/e${i + 1}.png` }));
const MESSAGES = '/conversations/:id/messages';
const TOOK: MockResponse = { status: 202, body: { line_id: 'line-1', generation: 1, run_id: 'run-1' } };

beforeEach(() => {
  document.documentElement.dataset.kit = '';
  vi.stubGlobal('fetch', async (file: string) => ({ ok: file === '/game-ui/emotes/emotes.json', json: async () => ({ emotes: EMOTES }) }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.kit;
});

const plus = (thread: HTMLElement) => within(thread).getByRole('button', { name: '附加' });
async function open(thread: HTMLElement) {
  fireEvent.click(plus(thread));
  fireEvent.click(await screen.findByRole('menuitem', { name: '战术表情' }));
  return screen.findByRole('menu', { name: '战术表情' });
}
const pick = async (thread: HTMLElement, name: string) => fireEvent.click(within(await open(thread)).getByRole('menuitem', { name }));
const answers = (...replies: MockResponse[]): MockRoute => ({ method: 'POST', path: MESSAGES, handler: () => replies.shift()! });
const picture = (row: HTMLElement) => row.querySelector<HTMLImageElement>('img[src^="/game-ui/emotes/"]')?.getAttribute('src');
const E7 = { text: '七', emote: { id: 'e7', ...answer } };

it('a picked emote goes out at once with what she answers it with, shows as its picture, and leaves the draft', async () => {
  const b = chatBridge([answers(TOOK)]);
  const thread = await mountChat();
  type(thread, '写到一半');
  await pick(thread, '七');
  await waitFor(() => expect(live(thread).map(picture)).toEqual(['/game-ui/emotes/icons/e7.png']));
  expect(live(thread)[0]!.textContent).toContain('七');
  expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([E7]);
  expect(box(thread).value).toBe('写到一半');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(plus(thread));
});

it('can be picked again once the card that asks to switch to her is cancelled', async () => {
  chatBridge();
  const thread = await mountChat();
  fireEvent.click(tab('佩丽卡'));
  await within(thread).findByText('不急。看完告诉我一声就行。');
  type(thread, '汇总一下');
  press(thread);
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await open(thread)).toBeTruthy();
});

it('the arrow keys walk the rows, and Esc gives the focus back', async () => {
  chatBridge();
  const thread = await mountChat();
  const list = await open(thread);
  const at = (key: string) => (fireEvent.keyDown(document.activeElement!, { key }), document.activeElement!.textContent);
  expect(document.activeElement!.textContent).toBe('一');
  expect(['ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowUp', 'End', 'ArrowRight', 'Home', 'ArrowLeft'].map(at)).toEqual(['二', '七', '七', '二', '七', '七', '一', '一']);
  fireEvent.keyDown(list, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(plus(thread));
});

it('without a model it stands alone: no line under it says that something was done', async () => {
  chatBridge([answers({ status: 200, body: { command: 'emote' } })]);
  const thread = await mountChat();
  await pick(thread, '七');
  await waitFor(() => expect(live(thread).map((r) => r.querySelectorAll('p').length)).toEqual([0]));
  expect(picture(live(thread)[0]!)).toBeTruthy();
});

it('one that failed goes out as an emote again, from the conversation and from the input', async () => {
  const stored = C1_TURNS.map((turn, i) => (i === C1_TURNS.length - 1 ? { ...turn, user_text: '七', emote: 'e7', reply: '', state: 'failed' } : turn));
  const b = chatBridge([answers({ status: 500, body: { error: 'internal_error' } }, TOOK),
    { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: stored, before: null, running: [] } }) }]);
  const thread = await mountChat('', '七');
  await waitFor(() => expect(picture(thread)).toBe('/game-ui/emotes/icons/e7.png'));
  fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
  fireEvent.click(await within(thread).findByRole('button', { name: '重新发送' }));
  await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([E7, E7]));
});

it('an app without the game’s art offers none and shows the words of one sent before', async () => {
  delete document.documentElement.dataset.kit;
  chatBridge([{ method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: [{ ...C1_TURNS[0]!, user_text: '七', emote: 'e7' }], before: null, running: [] } }) }]);
  const thread = await mountChat('', '七');
  expect(picture(thread)).toBeUndefined();
  fireEvent.click(plus(thread));
  expect(screen.queryByRole('menuitem', { name: '战术表情' })).toBeNull();
});

it('retrying a failed emote waits for the catalog instead of sending plain text', async () => {
  let resolveCatalog!: () => void;
  const catalogReady = new Promise<void>((r) => { resolveCatalog = r; });
  vi.stubGlobal('fetch', async (file: string) => {
    await catalogReady;
    return { ok: file === '/game-ui/emotes/emotes.json', json: async () => ({ emotes: EMOTES }) };
  });
  const stored = C1_TURNS.map((turn, i) => (i === C1_TURNS.length - 1 ? { ...turn, user_text: '七', emote: 'e7', reply: '', state: 'failed' } : turn));
  const b = chatBridge([answers(TOOK),
    { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: stored, before: null, running: [] } }) }]);
  const thread = await mountChat('', '七');
  fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
  resolveCatalog();
  await waitFor(() => expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([E7]));
});

it('retrying a failed emote without the game’s art aborts instead of sending plain text', async () => {
  delete document.documentElement.dataset.kit;
  const stored = C1_TURNS.map((turn, i) => (i === C1_TURNS.length - 1 ? { ...turn, user_text: '七', emote: 'e7', reply: '', state: 'failed' } : turn));
  const b = chatBridge([answers(TOOK),
    { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: stored, before: null, running: [] } }) }]);
  const thread = await mountChat('', '七');
  fireEvent.click(within(thread).getByRole('button', { name: '重试' }));
  await within(thread).findByText(/战术表情/);
  expect(b.of('POST', `/conversations/${C1}/messages`)).toEqual([]);
  expect(within(thread).getByRole('button', { name: '重试' })).toBeTruthy();
});
