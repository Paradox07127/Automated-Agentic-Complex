import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { ReleaseMailResponse } from '../../src/bridge/agentd-routes.generated';
import { createQueryClient } from '../../src/data/queryClient';
import { InboxPage } from '../../src/pages/inbox/Page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const release = (build: string, body: string): ReleaseMailResponse['releases'][number] =>
  ({ tag: `v0.2.0-${build}`, version: `0.2.0-${build}`, name: build, published_at: '2026-12-20T10:00:00Z', prerelease: false, url: `https://github.com/a/b/releases/tag/${build}`, body });
const NEWER = release('20261220.3', '## 修复\n\n- **新的一封**。<img src=x onerror=alert(1)><b>粗</b>\n');
const RUNNING = release('20261219.2', '## 修复\n\n- **正在用的**。\n');
const OLD = release('20261218.1', '## 修复\n\n- **旧的一封**。\n');

/** The page on build 20261219.2 with these releases saved, nothing read; `reachable`: GitHub answers a sync. */
async function mount(releases: ReleaseMailResponse['releases'], reachable = true, search = '') {
  const bridge = getBridge();
  const info = await bridge.app.info();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, version: '0.2.0', build: '20261219.2' });
  let read: string[] = [];
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (_method, path, body) => {
    if (path === '/release-mail/read') read = [...read, ...(body as { ids: string[] }).ids];
    const sync = path === '/release-mail/sync' ? { ok: reachable, offline: !reachable } : {};
    return { status: 200, body: { ...sync, releases, read, checked_at: releases.length > 0 ? '2026-12-20T12:00:00+00:00' : null } as never };
  });
  const router = createRouter({ routeTree: createRootRoute({ component: InboxPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { request };
}

const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const isNew = (name: string) => within(row(name).parentElement!).queryByText('NEW') !== null;

it('opens the first mail by itself; opening another clears its NEW and the count, 全部已读 the rest', async () => {
  const { request } = await mount([NEWER, RUNNING, OLD]);
  await waitFor(() => expect(screen.getByText('2 封未读')).toBeTruthy());
  expect([isNew('新的一封'), isNew('正在用的'), isNew('旧的一封')]).toEqual([false, true, true]);
  // The network's HTML is words on the page.
  expect(document.querySelector('[data-mail-text]')!.textContent).toContain('<b>粗</b>');
  fireEvent.click(row('旧的一封'));
  await waitFor(() => expect(screen.getByText('1 封未读')).toBeTruthy());
  expect([isNew('正在用的'), isNew('旧的一封')]).toEqual([true, false]);
  expect(request).toHaveBeenCalledWith('POST', '/release-mail/read', { ids: [`release:${OLD.tag}`] }, undefined);
  fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
  await waitFor(() => expect(isNew('正在用的')).toBe(false));
  expect(screen.getByRole('button', { name: '全部已读' }).getAttribute('aria-disabled')).toBe('true');
});

it('offers 下载更新 on a newer version only, and says why where the updater is not there', async () => {
  await mount([NEWER, RUNNING]);
  const action = vi.spyOn(getBridge().app, 'action').mockRejectedValue(new Error('not_implemented'));
  const download = await screen.findByRole('button', { name: '下载更新' });
  await act(async () => void fireEvent.click(download));
  expect(action).toHaveBeenCalledWith('check_updates');
  fireEvent.keyDown(document.body, { key: 'ArrowDown' });
  expect(row('正在用的').getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: '下载更新' })).toBeNull();
  const open = vi.spyOn(getBridge().open, 'url');
  fireEvent.click(screen.getByRole('button', { name: '前往 GitHub' }));
  expect(open).toHaveBeenCalledWith(RUNNING.url);
});

it('opens the mail a link names', async () => {
  await mount([NEWER, RUNNING, OLD], true, `&sel=${OLD.tag}`);
  await waitFor(() => expect(row('旧的一封').getAttribute('aria-pressed')).toBe('true'));
  expect(isNew('新的一封')).toBe(true);
});

it('offers 重试 while GitHub is out of reach with nothing saved, and shows saved mails with their time', async () => {
  const { request } = await mount([], false);
  const retry = await screen.findByRole('button', { name: '重试' });
  await act(async () => void fireEvent.click(retry));
  expect(request).toHaveBeenLastCalledWith('POST', '/release-mail/sync', { force: true }, undefined);
  cleanup();
  await mount([RUNNING], false);
  expect(await screen.findByText(/^现在连不上 GitHub，显示的是 2026\/12\/\d\d \d\d:\d\d 的内容$/)).toBeTruthy();
  expect(row('正在用的')).toBeTruthy();
});
