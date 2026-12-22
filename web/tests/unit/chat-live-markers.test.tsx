import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockResponse, MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { LiveTail } from '../../src/pages/chat/LiveTail';
import { ChatPage } from '../../src/pages/chat/Page';
import type { LiveReply } from '../../src/pages/chat/useChatFeed';

// Her live tail shows the run's assistant_text deltas before the line's text comes, without markers or inline sounds.

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
  window.location.hash = '';
});

async function liveRow() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const say: MockRoute = { method: 'POST', path: '/conversations/:id/messages', handler: async (): Promise<MockResponse> => ({ status: 202, body: { line_id: 'line-1', generation: 43, run_id: 'run-1', runtime: 'codex' } }) };
  const base = createFakeBridge({ surface: 'main', still: true, routes: [say] });
  let onEvent: ((e: StreamEvent) => void) | null = null;
  window.agenticComplex = { ...base, feed: { subscribe: (e) => ((onEvent = e), () => {}) } };
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(thread).findByText('按项目分组，不要按日期。');
  fireEvent.change(within(thread).getByRole('textbox', { name: '消息' }), { target: { value: '你好' } });
  fireEvent.keyDown(within(thread).getByRole('textbox', { name: '消息' }), { key: 'Enter' });
  const row = await waitFor(() => {
    const el = thread.querySelector<HTMLElement>('[data-live="line-1"]');
    expect(el).toBeTruthy();
    return el!;
  });
  const delta = (text_delta: string) =>
    act(() => onEvent?.({ event: 'agent_item', id: null, data: JSON.stringify({ kind: 'assistant_text', status: 'delta', work_kind: 'foreground', run_id: 'run-1', text_delta }) }));
  return { row, delta };
}

describe('live tail markers', () => {
  it('never shows a marker split across deltas', async () => {
    const { row, delta } = await liveRow();
    delta('好的[int');
    expect(await within(row).findByText('好的')).toBeTruthy();
    expect(row.textContent).not.toContain('[int');
    delta('ent:acknowledge]，马上[');
    expect(await within(row).findByText('好的，马上')).toBeTruthy();
    expect(row.textContent).not.toMatch(/\[|intent/);
    delta('笑]。');
    expect(await within(row).findByText('好的，马上。')).toBeTruthy();
  });
});

describe('live tail while she thinks', () => {
  it('says she is writing a reply, and after 10 s that a slow model can take longer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const reply: LiveReply = { line_id: 'line-1', conversation_id: 'c1', run_id: 'run-1', generation: 1, said: '你好', options: { look: false }, at: NOW, side: false, text: '', items: '', final: false, error: null, cancelled: false };
    render(<LiveTail replies={[reply]} roleName="陈千语" frontTitle={null} incomplete={false} runEnd={null} onFront={() => {}} onQueue={() => {}} onRetry={async () => 'sent'} sending={false} />);
    expect(screen.getByText('陈千语 正在写回复')).toBeTruthy();
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.getByText(/^陈千语 还在写回复。较慢的模型或本机模型可能要一分钟以上/)).toBeTruthy();
  });
});
