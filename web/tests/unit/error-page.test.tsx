// A page, the stack or the whole window that throws shows one line in the user's language, writes the log and recovers on 重试.
import { RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { RootErrorBoundary } from '../../src/shell/ErrorPage';
import { createAppRouter } from '../../src/shell/router';
import { StackErrorBoundary } from '../../src/surfaces/desktop/StackErrorBoundary';
import { stubMatchMedia } from './mediaStub';
import { WithQuery } from './withQuery';

const boom = vi.hoisted(() => ({ fail: true }));

function Broken() {
  if (boom.fail) throw new Error('kaboom');
  return <p>恢复了</p>;
}

vi.mock('../../src/shell/registry', async (original) => {
  const real = await original<typeof import('../../src/shell/registry')>();
  const pageRoutes = real.pageRoutes.map((r) => (r.id === 'inbox' ? { ...r, component: Broken } : r));
  return { ...real, pageRoutes, findRoute: (p: string) => pageRoutes.find((r) => `/${r.id}` === p) };
});

let logged: () => string;
beforeEach(() => {
  boom.fail = true;
  stubMatchMedia();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  logged = () => errors.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function recovers() {
  boom.fail = false;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('恢复了')).toBeTruthy();
}

it('a page: the navigation stays', async () => {
  window.location.hash = '#/inbox';
  render(<RouterProvider router={createAppRouter()} />, { wrapper: WithQuery });
  expect(await screen.findByText('当前页面发生错误，已写入日志')).toBeTruthy();
  expect(document.querySelector('[data-page-fault="error"]')).toBeTruthy();
  expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy();
  // The shell records this line in error.jsonl.
  expect(logged()).toMatch(/^page_exception: \/inbox: Error: kaboom\n\{"cause":"unknown".*\}\nat \S+/m);
  await recovers();
});

it('an unknown page', async () => {
  window.location.hash = '#/nonesuch';
  render(<RouterProvider router={createAppRouter()} />, { wrapper: WithQuery });
  // The packaged walks on both systems read this attribute.
  await waitFor(() => expect(document.querySelector('[data-page-fault="missing"]')).toBeTruthy());
});

it('the desktop stack', async () => {
  window.location.hash = '#/console';
  const size = vi.spyOn(window.agenticComplex!.window, 'setContentSize');
  const regions = vi.spyOn(window.agenticComplex!.window, 'setInteractiveRegions');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-region') ? new DOMRect(24, 12, 392, 40) : new DOMRect(0, 0, 440, 64);
  });
  const { container } = render(<StackErrorBoundary><Broken /></StackErrorBoundary>);
  expect(size).toHaveBeenCalledWith({ width: 440, height: 64, failed: true });
  expect(regions).toHaveBeenCalledWith([{ x: 24, y: 12, width: 392, height: 40 }]);
  expect(container.textContent).toContain('浮窗出错');
  expect(container.textContent).not.toContain('kaboom');
  await recovers();
});

it('the main window: the error can be copied, and a failed copy says so there', async () => {
  const { container } = render(<RootErrorBoundary><Broken /></RootErrorBoundary>);
  expect(screen.getByText('主窗口发生错误，已写入日志')).toBeTruthy();
  expect(container.textContent).not.toContain('kaboom');
  expect(logged()).toContain('page_exception: Error: kaboom');
  const write = vi.spyOn(window.agenticComplex!.clipboard, 'writeText').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
  fireEvent.click(screen.getByRole('button', { name: '复制错误' }));
  fireEvent.click(await screen.findByRole('button', { name: '已复制' }));
  expect(write).toHaveBeenCalledWith(expect.stringContaining('Error: kaboom'));
  expect(await screen.findByText('当前环境暂不支持复制诊断信息')).toBeTruthy();
  await recovers();
});

it('a thrown text is logged with its place, as it has no stack', async () => {
  await import('../../src/shell/pageException');
  window.dispatchEvent(new ErrorEvent('error', { error: 'kaboom', message: 'Uncaught kaboom', filename: 'assets/main.js', lineno: 3, colno: 14 }));
  expect(logged()).toContain('page_exception: kaboom');
  expect(logged()).toContain('at assets/main.js:3:14');
});

it('a bridge call nobody caught is logged with its code, without the detail, which may hold private text', async () => {
  await import('../../src/shell/pageException');
  window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: { code: 'op_failed', detail: "EACCES: open '/Users/someone/config.json'" } }));
  expect(logged()).toContain('page_exception: op_failed\n');
  expect(logged()).not.toContain('someone');
});
