import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockResponse, MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { ChatPage } from '../../src/pages/chat/Page';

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
  it('hides intent and emotion markers and inline sounds, and keeps other brackets', async () => {
    const { row, delta } = await liveRow();
    delta('[intent:greet][emotion:happy]你好[笑]，(laugh)看 [note] 这里。');
    expect(await within(row).findByText('你好，看 [note] 这里。')).toBeTruthy();
  });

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
