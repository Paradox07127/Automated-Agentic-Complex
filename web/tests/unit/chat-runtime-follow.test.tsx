import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { MockRoute } from '../../src/mock';
import { NOW } from '../../src/mock/fixtures';
import { runtime } from '../../src/mock/runtime';
import { ChatPage } from '../../src/pages/chat/Page';

// The chat page's kernel state follows agentd's runtime notices while the page is open.

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

describe('a runtime notice while the chat page is open', () => {
  it('reads the runtime again and shows that the kernel is no longer ready', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    let wire = runtime(null);
    const route: MockRoute = { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: wire }) };
    const base = createFakeBridge({ surface: 'main', still: true, routes: [route] });
    const subs: Array<(e: StreamEvent) => void> = [];
    window.agenticComplex = { ...base, feed: { subscribe: (e) => (subs.push(e), () => {}) } };
    const router = createRouter({ routeTree: createRootRoute({ component: ChatPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const thread = await screen.findByRole('region', { name: '消息' });
    await within(thread).findByText('按项目分组，不要按日期。');
    expect(within(thread).queryByText('AI 引擎未就绪')).toBeNull();
    wire = runtime('logged-out');
    act(() => subs.forEach((s) => s({ event: 'runtime', id: null, data: JSON.stringify({ revision: 1 }) })));
    expect(await within(thread).findByText('AI 引擎未就绪')).toBeTruthy();
  });
});
