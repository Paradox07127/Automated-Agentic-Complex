// 对话页：话题操作的回包只改仍在屏上的话题；上一轮的结束行在下一轮开始时消失；读消息失败时不画示例问题。
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { fromConversation } from '../../src/domain';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
import { ChatPage } from '../../src/pages/chat/Page';
import { useChatFeed } from '../../src/pages/chat/useChatFeed';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsOn();
  notifyManager.setScheduler(queueMicrotask);
});

afterEach(() => {
  pluginsReset();
  notifyManager.setScheduler(defaultScheduler);
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

/** The fake bridge over `routes`; `emit` plays a feed event. */
function bridge(routes: MockRoute[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({ surface: 'main', still: true, routes });
  let onEvent: ((e: StreamEvent) => void) | null = null;
  window.agenticComplex = { ...base, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
  return { emit: (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) })) };
}

/** A route that answers only once `open()` is called. */
function held(method: MockRoute['method'], path: string, body: unknown) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const route: MockRoute = { method, path, handler: async () => (await gate, { status: 200, body }) };
  return { route, open };
}

describe('topic actions answer for the topic still on screen', () => {
  const A = fromConversation(WIRE_CONVERSATIONS[0]!, NOW);

  function deps(over: Partial<ChatDeps>): ChatDeps {
    return {
      conv: A, shown: () => A.id, character: 'si', present: 'si', askSwap: async () => true, task: null, run: null, view: null, busy: false,
      setLocal: () => {}, setAnswered: () => {}, setCancelled: () => {}, setFailed: () => {}, dropFailed: () => {}, setSending: () => {}, setBusyDecide: () => {}, setNotice: () => {},
      select: () => {}, editTitle: () => {}, addReply: () => {}, settleReply: () => {},
      reload: { list: () => {}, turns: () => {}, tasks: () => {}, present: () => {}, runtime: async () => undefined },
      push: () => {}, failSend: false, ...over,
    };
  }

  it('archiving A, then opening B before the reply: B stays selected', async () => {
    const put = held('PUT', '/conversations/:id', WIRE_CONVERSATIONS[0]);
    bridge([put.route]);
    let shown = A.id;
    const select = vi.fn();
    const pending = createChatActions(deps({ shown: () => shown, select })).archive(A);
    shown = 'conv-b';
    put.open();
    await pending;
    expect(select).not.toHaveBeenCalled();
  });

  it('a new topic whose reply comes after the user moved on is neither selected nor renamed', async () => {
    const post = held('POST', '/conversations', { ...WIRE_CONVERSATIONS[0]!, id: 'conv-new' });
    bridge([post.route]);
    let shown = A.id;
    const select = vi.fn();
    const editTitle = vi.fn();
    const pending = createChatActions(deps({ shown: () => shown, select, editTitle })).newConversation();
    shown = 'conv-b';
    post.open();
    await pending;
    expect(select).not.toHaveBeenCalled();
    expect(editTitle).not.toHaveBeenCalled();
  });
});

describe('the end line of a run', () => {
  const C = 'conv-1';
  const ended = { run_id: 'run-1', conversation_id: C, phase: 'completed', work_kind: 'foreground', outcome: 'passed' };

  it('goes when the next foreground run of this conversation starts', () => {
    const b = bridge();
    const { result } = renderHook(() => useChatFeed(C, { turns: () => {}, tasks: () => {}, reload: () => {} }));
    b.emit('agent_run', ended);
    expect(result.current.runEnd?.run_id).toBe('run-1');
    b.emit('agent_run', { run_id: 'run-2', conversation_id: C, phase: 'running', work_kind: 'foreground' });
    expect(result.current.runEnd).toBeNull();
  });

  it('goes when a new line is sent from here', () => {
    const b = bridge();
    const { result } = renderHook(() => useChatFeed(C, { turns: () => {}, tasks: () => {}, reload: () => {} }));
    b.emit('agent_run', ended);
    act(() => result.current.add({ line_id: 'local-1', conversation_id: C, run_id: null, generation: 0, said: '再来', options: { look: false, no_memory: false }, at: NOW, side: false }));
    expect(result.current.runEnd).toBeNull();
  });

  it('stays when a background job of this conversation starts', () => {
    const b = bridge();
    const { result } = renderHook(() => useChatFeed(C, { turns: () => {}, tasks: () => {}, reload: () => {} }));
    b.emit('agent_run', ended);
    b.emit('agent_run', { run_id: 'bg-1', conversation_id: C, phase: 'running', work_kind: 'background' });
    expect(result.current.runEnd?.run_id).toBe('run-1');
  });
});

describe('a failed /turns read', () => {
  it('does not offer the example questions of an empty conversation', async () => {
    // A topic with no tasks or questions: its stream holds only what /turns brings.
    bridge([
      { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: [{ ...WIRE_CONVERSATIONS[0]!, id: 'conv-x' }], busy: false } }) },
      { method: 'GET', path: '/conversations/:id/turns', handler: () => ({ status: 500, body: { error: 'internal' } }) },
      { method: 'GET', path: '/agent/interactions', handler: () => ({ status: 200, body: { requests: [] } }) },
    ]);
    const root = createRootRoute({ component: ChatPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ToastHost />
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByRole('button', { name: '重试' });
    expect(within(thread).queryByRole('button', { name: '帮我想想晚饭吃什么' })).toBeNull();
  });
});
