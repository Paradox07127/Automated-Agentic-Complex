import { defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { fromConversation, fromRuntimePublic } from '../../src/domain';
import type { MockRoute } from '../../src/mock';
import { NOW, WIRE_CONVERSATIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { createChatActions, type ChatDeps } from '../../src/pages/chat/actions';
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
      conv: A, shown: () => A.id, character: 'si', present: 'si', askSwap: async () => true, busy: false,
      setFailed: () => {}, dropFailed: () => {}, setSending: () => {}, setNotice: () => {},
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

  it('a new topic from a tab menu leaves the topic the user opened before the reply came', async () => {
    const post = held('POST', '/conversations', { ...WIRE_CONVERSATIONS[0]!, id: 'conv-new' });
    bridge([post.route]);
    let stays = true;
    const select = vi.fn();
    const editTitle = vi.fn();
    const pending = createChatActions(deps({ select, editTitle })).newConversation({ id: 'si', stays: () => stays });
    stays = false;
    post.open();
    await pending;
    expect(select).not.toHaveBeenCalled();
    expect(editTitle).not.toHaveBeenCalled();
  });

  it('换她出来 says it is under way while it waits for her to come out', async () => {
    const state = held('GET', '/state', { character: 'si' });
    bridge([state.route]);
    const push = vi.fn();
    const pending = createChatActions(deps({ push })).swap('si', '示例乙');
    expect(push.mock.calls.map((c) => c[0])).toEqual(['正在换「示例乙」出场…']);
    state.open();
    await pending;
    expect(push.mock.calls.map((c) => c[0])).toEqual(['正在换「示例乙」出场…', '已切换「示例乙」出场']);
  });

  it('重新检测 with chat on its own kernel names that kernel, not the ready main one', async () => {
    const wire = { ...WIRE_RUNTIME, ready: true, routes: { ...WIRE_RUNTIME.routes, chat: { ...WIRE_RUNTIME.routes.chat, follows_main: false, ready: false } } };
    const push = vi.fn();
    await createChatActions(deps({ push, reload: { ...deps({}).reload, runtime: async () => ({ wire, info: fromRuntimePublic(wire) }) } })).recheck();
    expect(push.mock.calls[0]![0]).toBe('重新检测：对话用的 AI 引擎仍未就绪，请到 设置 › AI 引擎 › 按用途分配 AI 引擎 检查对话的 AI 引擎');
  });
});
