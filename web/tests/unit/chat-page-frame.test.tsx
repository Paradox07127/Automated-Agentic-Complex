import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { HANDOVER } from '../../src/mock/fixtures/chatDemo';
import { ChatPage } from '../../src/pages/chat/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

// findBy*/waitFor give up after 1 s by default, which a loaded gate machine can exceed between a route change and its render.
configure({ asyncUtilTimeout: 3000 });

// The chat page's frame: deep links, the end states of the roster, the topic column, the character tabs, the cards.

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.getElementById('ef-modal-root')?.remove();
  delete window.agenticComplex;
  window.location.hash = '';
});

function bridge(routes: MockRoute[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({ surface: 'main', still: true, routes });
  // Every subscriber hears a push, as from the shell: the page listens for her character and for her voice.
  const subs = new Set<(s: AvatarState) => void>();
  const pushed: { state: ((s: AvatarState) => void) | null } = { state: (s) => subs.forEach((cb) => cb(s)) };
  window.agenticComplex = {
    ...base,
    avatar: { ...base.avatar, onState: (cb) => (subs.add(cb), () => void subs.delete(cb)) },
    feed: { subscribe: () => () => {} },
  };
  return pushed;
}

function mountPage(search = '') {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

async function mount(search = '', ready: string | RegExp = '按项目分组，不要按日期。') {
  const client = mountPage(search);
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(thread).findByText(ready);
  return { thread, client };
}

const tab = (name: string) => within(screen.getByRole('tablist', { name: '角色' })).getByRole('tab', { name: new RegExp(`^${name}`) });
const rightClick = (el: Element) => fireEvent.contextMenu(el, { clientX: 40, clientY: 60 });

describe('a link into the chat', () => {
  it('?conv= of another character reads no turns of the shown character\'s topic while it finds the owner', async () => {
    bridge();
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request');
    await mount(`&conv=${HANDOVER}`, '不急。看完告诉我一声就行。');
    expect(request.mock.calls.map(([m, p]) => `${m} ${String(p)}`).filter((c) => /^GET \/conversations\/[^/]+\/turns/.test(c))).toEqual([`GET /conversations/${HANDOVER}/turns`]);
  });
});

describe('no character to show', () => {
  const noState = (calls: { lists: number }) => {
    const base = window.agenticComplex!;
    window.agenticComplex = {
      ...base,
      character: { ...base.character, list: async () => (calls.lists++, []) },
      agentd: { ...base.agentd, request: (async (method: string, path: string, body?: unknown) => (path === '/state' ? { status: 200, body: { character: null } } : base.agentd.request(method as never, path, body))) as never },
    };
  };

  it('an empty roster ends in a message with import and retry, not a skeleton', async () => {
    bridge();
    const calls = { lists: 0 };
    noState(calls);
    mountPage();
    expect(await screen.findByText('尚无可用角色')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '前往角色页导入' }));
    expect(window.location.hash).toMatch(/\/character\?.*pane=manage/);
    const before = calls.lists;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(calls.lists).toBeGreaterThan(before));
  });

  it('unreadable character reads end in an error with retry and the import link', async () => {
    bridge();
    const base = window.agenticComplex!;
    let lists = 0;
    window.agenticComplex = {
      ...base,
      character: { ...base.character, list: async () => Promise.reject((lists++, new Error('down'))) },
      agentd: { ...base.agentd, request: (async () => ({ status: 500, body: null })) as never },
    };
    mountPage();
    expect(await screen.findByText(/读取角色列表失败/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '前往角色页导入' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(lists).toBeGreaterThan(1));
  });
});

describe('the topic column and the tabs', () => {
  it('佩丽卡的专属记忆 opens the memory page for that character', async () => {
    bridge();
    await mount();
    rightClick(tab('佩丽卡'));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '佩丽卡 的专属记忆' }));
    expect(window.location.hash).toMatch(/\/memory\?.*owner=voice_a/);
  });

  it('the character on the desktop follows the avatar’s pushed state', async () => {
    const pushed = bridge();
    await mount();
    expect(tab('祀').getAttribute('aria-label')).toBe('祀，在桌面');
    act(() => pushed.state?.({ running: true, visible: true, scale: 1, clickThroughAll: false, speaking: false, characterId: 'voice_a', appearanceId: null }));
    await waitFor(() => expect(tab('佩丽卡').getAttribute('aria-label')).toBe('佩丽卡，在桌面'));
  });
});
