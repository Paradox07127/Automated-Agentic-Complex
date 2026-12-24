// A first read that fails says so: the home disc does not read as "nothing waits", nor the guide's roster as "no character".
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { HomePage } from '../../src/pages/home/Page';
import { OnboardingPage } from '../../src/pages/onboarding/Page';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  delete window.agenticComplex;
});

describe('主页 · 圆盘', () => {
  it.each([
    ['fails', { status: 503, body: { error: 'down' } }, '读取失败', true],
    ['meets no agentd', { status: 0, body: null, error: { code: 'offline' } }, '未连接', false],
  ])('says so, not 当前无待处理事项, when the first /agent/snapshot read %s', async (_name, answer, words, again) => {
    // 外部接入 alone: 待处理 is read, 在做 is not, so the disc shows the 待处理 page.
    pluginsOn('external_access');
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (path.split('?')[0] === '/agent/snapshot' ? answer : await real(method, path, body)) as never,
    );
    const root = createRootRoute({ component: HomePage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const disc = await screen.findByRole('region', { name: '待处理' });
    await vi.waitFor(() => expect(disc.textContent).toContain(words));
    expect(disc.textContent).not.toContain('当前无待处理事项');
    expect(within(disc).queryByRole('button', { name: '重试' }) != null).toBe(again);
  });
});

describe('首次设置 · 01 角色', () => {
  it('shows a failed roster read with 重试, not 尚未导入角色, and reads again on 重试', async () => {
    const fake = createFakeBridge({ surface: 'onboarding', still: true });
    let fail = true;
    const list = vi.fn(async () => {
      if (fail) throw { code: 'offline' };
      return fake.character.list();
    });
    window.agenticComplex = { ...fake, character: { ...fake.character, list } } as AgenticComplexBridge;
    const root = createRootRoute({ component: OnboardingPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
    render(<QueryClientProvider client={createQueryClient()}><RouterProvider router={router} /></QueryClientProvider>);
    const bar = await screen.findByText(/读取名册失败/);
    const alert = bar.closest('[role="alert"]') as HTMLElement;
    expect(screen.queryByText(/尚未导入角色/)).toBeNull();
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(within(screen.getByRole('radiogroup', { name: '角色名册' })).getAllByRole('radio').length).toBeGreaterThan(0));
    expect(screen.queryByText(/读取名册失败/)).toBeNull();
  });
});
