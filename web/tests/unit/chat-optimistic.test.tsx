import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { fromConversation } from '../../src/domain';
import type { MockResponse, MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { atS } from '../../src/mock/fixtures/clock';
import { C1 } from '../../src/mock/fixtures/ids';
import { wireTurn } from '../../src/mock/fixtures/wire/chat';
import { WIRE_TURNS } from './chatTurns';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
import { ChatPage } from '../../src/pages/chat/Page';
import type { LiveReply } from '../../src/pages/chat/useChatFeed';

/** The page's live replies as its feed last returned them, shown or not. */
const feed = vi.hoisted(() => ({ replies: [] as readonly unknown[] }));
vi.mock('../../src/pages/chat/useChatFeed', async (original) => {
  const real = await original<typeof import('../../src/pages/chat/useChatFeed')>();
  return {
    ...real,
    useChatFeed: (...a: Parameters<typeof real.useChatFeed>) => {
      const f = real.useChatFeed(...a);
      feed.replies = f.replies;
      return f;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** A fake bridge whose n-th send waits until `reply(n, res)` answers it; `emit` plays a feed event. */
function bridge(routes: MockRoute[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const held: Array<(res: MockResponse) => void> = [];
  const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: () => new Promise<MockResponse>((resolve) => held.push(resolve)) };
  const base = createFakeBridge({ surface: 'main', still: true, routes: [say, ...routes] });
  let onEvent: ((e: StreamEvent) => void) | null = null;
  window.agenticComplex = { ...base, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
  return {
    emit: (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) })),
    reply: async (n: number, res: MockResponse) => {
      await waitFor(() => expect(held.length).toBeGreaterThanOrEqual(n));
      await act(async () => held[n - 1]!(res));
    },
  };
}

const accepted = (n: number): MockResponse => ({ status: 202, body: { line_id: `line-${n}`, generation: 43, run_id: `run-${n}`, runtime: 'codex' } });

async function mount() {
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  // Resolve the current thread after the router has replaced its loading view.
  return waitFor(() => {
    const thread = screen.getByRole('region', { name: '消息' });
    within(thread).getByText(WIRE_TURNS.at(-1)!.user_text);
    return thread;
  }, { timeout: 3000 });
}

function send(thread: HTMLElement, text: string) {
  fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: text } });
  fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
}

const live = (thread: HTMLElement) => [...thread.querySelectorAll<HTMLElement>('[data-live]')];

describe('a chat line shows the moment it is sent', () => {
  it('a failed send takes the line back out and keeps the send-failed notice', async () => {
    const { reply } = bridge();
    const thread = await mount();
    send(thread, '这句发不出去');
    expect(live(thread)).toHaveLength(1);

    await reply(1, { status: 503, body: { error: { code: 'unavailable', message: 'down' } } });
    expect(await within(thread).findByText(/发送失败/)).toBeTruthy();
    expect(live(thread)).toHaveLength(0);
    // The failed line outlives the page; the next case starts without it.
    fireEvent.click(within(thread).getByRole('button', { name: '放弃' }));
  });

  it('retains chunks and final status when the event stream wins the race with the 202', async () => {
    const { emit, reply } = bridge();
    const thread = await mount();
    send(thread, '请先核对统计，再给结论');
    const [row] = live(thread);
    emit('line', { line_id: 'unrelated-line', text_delta: '另一个会话', final: true, conversation_id: 'other' });
    emit('line', { line_id: 'line-1', text_delta: '已经核对。', final: false, conversation_id: C1 });
    emit('line', { line_id: 'line-1', text_delta: '共三条。', final: true, conversation_id: C1, provider: 'openai', account_label: 'codex_login' });

    await reply(1, accepted(1));
    expect(live(thread)).toEqual([row]);
    expect(await within(row!).findByText('已经核对。共三条。')).toBeTruthy();
    expect(within(row!).queryByText(/在想|另一个会话/)).toBeNull();
  });

  it('a reply cut off by a backend restart ends with why and a retry, not a promise of the rest', async () => {
    const { emit, reply } = bridge();
    const thread = await mount();
    send(thread, '讲讲这周的提交');
    await reply(1, accepted(1));
    emit('line', { line_id: 'line-1', text_delta: '先看一下', final: false, conversation_id: C1 });
    emit('reset', { reason: 'other_process' });

    const [row] = live(thread);
    expect(await within(row!).findByText(/后台服务已重启，本轮回复未完成/)).toBeTruthy();
    expect(within(thread).queryByText(/回复完成后将显示完整内容/)).toBeNull();
    expect(within(row!).getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('a stop said mid-reply does not stay below the lines that came after it', async () => {
    let landed = false;
    const later = wireTurn(C1, 309, 'line-2', 'text', '换个话题', '好的。', atS(14, 30), atS(14, 30, 5));
    const turns: MockRoute = { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 200, body: { turns: landed ? [...WIRE_TURNS, later] : WIRE_TURNS, before: null } }) };
    const { emit, reply } = bridge([turns]);
    const thread = await mount();
    send(thread, '停下');
    await reply(1, { status: 200, body: { command: 'stop', generation: 43 } });
    send(thread, '换个话题');
    await reply(2, accepted(2));
    landed = true;
    emit('line', { line_id: 'line-2', text_delta: '好的。', final: true, conversation_id: C1 });

    await waitFor(() => expect(live(thread)).toHaveLength(0));
    expect([...thread.querySelectorAll('[data-kind="me"]')].at(-1)?.textContent).toContain('换个话题');
    // Neither the landed line nor the note above it shows again, so the page keeps neither.
    await waitFor(() => expect(feed.replies).toHaveLength(0));
  });

  it('two quick lines each take their own 202', async () => {
    const { reply } = bridge();
    const rows: Array<Partial<LiveReply>> = [];
    const deps: ChatDeps = {
      conv: fromConversation(WIRE_CONVERSATIONS[0]!, NOW),
      character: 'si',
      present: 'si',
      askSwap: async () => true,
      shown: () => null,
      busy: false,
      setFailed: () => {},
      dropFailed: () => {},
      setSending: () => {},
      setNotice: () => {},
      select: () => {},
      editTitle: () => {},
      addReply: (r) => void rows.push({ ...r }),
      settleReply: (id, r) => Object.assign(rows.find((x) => x.line_id === id)!, r),
      reload: { list: () => {}, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined },
      push: () => {},
      failSend: false,
    };
    const a = createChatActions(deps);
    const first = a.send('第一句');
    const second = a.send('第二句');
    expect(rows.map((r) => r.said)).toEqual(['第一句', '第二句']);
    expect(rows[0]!.line_id).not.toBe(rows[1]!.line_id);

    await reply(2, accepted(2));
    await reply(1, accepted(1));
    await Promise.all([first, second]);
    expect(rows.map((r) => [r.said, r.line_id, r.run_id])).toEqual([['第一句', 'line-1', 'run-1'], ['第二句', 'line-2', 'run-2']]);
  });
});
