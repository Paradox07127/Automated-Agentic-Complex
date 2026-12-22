// A page or stack that throws shows a one-line Chinese error (sidebar kept), logs through console.error, and recovers on 重试.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { RootErrorBoundary } from '../../src/shell/ErrorPage';
import { createAppRouter } from '../../src/shell/router';
import { StackErrorBoundary } from '../../src/surfaces/stack/StackErrorBoundary';
import { stubMatchMedia } from './mediaStub';

const boom = vi.hoisted(() => ({ fail: true }));

vi.mock('../../src/shell/registry', async (original) => {
  const real = await original<typeof import('../../src/shell/registry')>();
  const route: (typeof real.pageRoutes)[number] = {
    id: 'boom',
    path: '/boom',
    title: '试炸',
    en: 'boom',
    order: 999,
    group: 'secondary',
    component: () => {
      if (boom.fail) throw new Error('kaboom in page');
      return <p>页面恢复了</p>;
    },
    demos: [],
  };
  const pageRoutes = [...real.pageRoutes, route];
  return { ...real, pageRoutes, findRoute: (p: string) => pageRoutes.find((r) => r.path === p) };
});

beforeEach(() => {
  boom.fail = true;
  stubMatchMedia();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('page error', () => {
  it('shows the Chinese error inside the content area, keeps the sidebar, logs the path and recovers on 重试', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.location.hash = '#/boom';
    const router = createAppRouter();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('当前页面发生错误，已写入日志')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy();
    expect(screen.queryByText('Something went wrong!')).toBeNull();
    const main = document.querySelector('main') as HTMLElement;
    expect(main.textContent).toContain('当前页面发生错误');
    // The English message is only inside a closed fold.
    const fold = screen.getByRole('button', { name: '详情' });
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(main.textContent).not.toContain('kaboom in page');
    fireEvent.click(fold);
    expect(main.textContent).toContain('kaboom in page');
    expect(screen.getByRole('button', { name: '复制错误' })).toBeTruthy();
    const logged = errors.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    // One line the shell records in error.jsonl: the route and message, then the first component frame.
    expect(logged).toMatch(/^page_exception: \/boom: Error: kaboom in page\n\s*at \S+/m);

    boom.fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('页面恢复了')).toBeTruthy();
    expect(screen.queryByText('当前页面发生错误，已写入日志')).toBeNull();
  });
});

describe('stack error', () => {
  it('folds to one Chinese line with 重试 and no English', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = { fail: true };
    function Card() {
      if (state.fail) throw new Error('kaboom in stack');
      return <p>浮窗恢复了</p>;
    }
    const { container } = render(
      <StackErrorBoundary>
        <Card />
      </StackErrorBoundary>,
    );
    expect(screen.getByText('浮窗出错，没能显示，原因未知。点重试；反复出现时在「诊断」复制诊断信息')).toBeTruthy();
    expect(container.textContent).not.toMatch(/kaboom/);
    expect(errors.mock.calls.map((c) => c.map(String).join(' ')).join('\n')).toContain('kaboom in stack');
    state.fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('浮窗恢复了')).toBeTruthy();
  });
});

describe('main window root error', () => {
  it('shows one Chinese line with 重试, logs page_exception with the first component frame, and recovers', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = { fail: true };
    function Shell() {
      if (state.fail) throw new Error('kaboom at root');
      return <p>主窗口恢复了</p>;
    }
    const { container } = render(
      <RootErrorBoundary>
        <Shell />
      </RootErrorBoundary>,
    );
    expect(screen.getByText('主窗口发生错误，已写入日志')).toBeTruthy();
    expect(container.textContent).not.toMatch(/kaboom/);
    const reports = errors.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('page_exception: '));
    expect(reports).toHaveLength(1);
    const [first, frame] = reports[0]!.split('\n');
    expect(first).toBe('page_exception: Error: kaboom at root');
    expect(frame).toMatch(/^at Shell\b/);
    // As on a page: the original text stays folded, and 复制错误 hands it over when 重试 does not help.
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    const copied = vi.spyOn(window.agenticComplex.clipboard, 'writeText').mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: '详情' }));
    expect(container.textContent).toContain('kaboom at root');
    fireEvent.click(screen.getByRole('button', { name: '复制错误' }));
    expect(copied).toHaveBeenCalledWith(expect.stringContaining('Error: kaboom at root'));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
    state.fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('主窗口恢复了')).toBeTruthy();
  });

  it('says in the fallback itself when copying fails, as no toast host is left, and drops 已复制', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function Shell(): ReactNode {
      throw new Error('kaboom at root');
    }
    render(
      <RootErrorBoundary>
        <Shell />
      </RootErrorBoundary>,
    );
    const write = vi.spyOn(window.agenticComplex!.clipboard, 'writeText').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getByRole('button', { name: '复制错误' }));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '已复制' }));
    expect((await screen.findByText('当前环境暂不支持复制诊断信息')).closest('[role="alert"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制错误' })).toBeTruthy();
    expect(write).toHaveBeenCalledTimes(2);
  });
});
