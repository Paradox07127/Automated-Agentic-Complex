import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { ChatPage } from '../../src/pages/chat/Page';
import { useChatFeed } from '../../src/pages/chat/useChatFeed';

// What the chat page reads again after the feed lost events.

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

describe('a feed reset while her list has no topic', () => {
  it('reads no turns of a topic that does not exist', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const none: MockRoute = { method: 'GET', path: '/conversations', handler: () => ({ status: 200, body: { conversations: [], busy: false } }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [none] });
    const paths: string[] = [];
    let onEvent: ((e: StreamEvent) => void) | null = null;
    window.agenticComplex = {
      ...base,
      agentd: { ...base.agentd, request: (method, path, body) => (paths.push(`${method} ${path}`), base.agentd.request(method, path, body)) },
      feed: { subscribe: (e) => ((onEvent = e), () => {}) },
    };
    const router = createRouter({ routeTree: createRootRoute({ component: ChatPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByRole('textbox', { name: '消息' });
    const lists = () => paths.filter((p) => p.startsWith('GET /conversations?')).length;
    const before = lists();
    act(() => onEvent?.({ event: 'reset', id: null, data: '' }));
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    expect(paths.filter((p) => p.startsWith('GET /conversations/'))).toEqual([]);
  });
});

describe('the missing-text hint', () => {
  it('stays with the reply that was streaming when events were lost, not the next one', () => {
    const base = createFakeBridge({ surface: 'main', still: true });
    let onEvent: ((e: StreamEvent) => void) | null = null;
    let lost: (() => void) | undefined;
    window.agenticComplex = { ...base, feed: { subscribe: (e, l) => ((onEvent = e), (lost = l), () => {}) } };
    const { result } = renderHook(() => useChatFeed('conv-a', { turns: () => {}, tasks: () => {}, reload: () => {} }));
    const send = (line_id: string) => act(() => result.current.add({ line_id, conversation_id: 'conv-a', run_id: null, generation: 1, said: 'hi', options: { look: false }, at: NOW, side: false }));
    send('line-1');
    act(() => lost?.());
    expect(result.current.incomplete).toBe(true);
    act(() => onEvent?.({ event: 'line', id: null, data: JSON.stringify({ line_id: 'line-1', conversation_id: 'conv-a', text_delta: '好', final: true }) }));
    send('line-2');
    expect(result.current.incomplete).toBe(false);
  });
});

describe('her words for a line not sent here', () => {
  it('do not render the page again', () => {
    const base = createFakeBridge({ surface: 'main', still: true });
    let onEvent: ((e: StreamEvent) => void) | null = null;
    window.agenticComplex = { ...base, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
    let renders = 0;
    const { result } = renderHook(() => (renders++, useChatFeed('conv-a', { turns: () => {}, tasks: () => {}, reload: () => {} })));
    act(() => result.current.add({ line_id: 'line-1', conversation_id: 'conv-a', run_id: 'run-1', generation: 1, said: 'hi', options: { look: false }, at: NOW, side: false }));
    const before = renders;
    const emit = (event: string, data: unknown) => act(() => onEvent?.({ event, id: null, data: JSON.stringify(data) }));
    for (let i = 0; i < 5; i++) {
      emit('line', { line_id: 'desk-voice', conversation_id: 'conv-b', text_delta: '嗯' });
      emit('agent_item', { run_id: 'run-other', kind: 'assistant_text', status: 'delta', work_kind: 'foreground', text_delta: '嗯' });
    }
    // React may render once before it sees the state unchanged; ten events must not make ten.
    expect(renders).toBeLessThanOrEqual(before + 1);
    emit('line', { line_id: 'line-1', conversation_id: 'conv-a', text_delta: '好' });
    expect(result.current.replies[0]?.text).toBe('好');
  });
});
