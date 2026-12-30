import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import type { ReleaseMailResponse } from '../../src/bridge/agentd-routes.generated';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { InboxPage } from '../../src/pages/inbox/Page';
import { ConsoleSlot } from '../../src/surfaces/desktop/cmd/console/ConsoleSlot';
import { mountPage } from './mountPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const release = (build: string, name: string): ReleaseMailResponse['releases'][number] =>
  ({ tag: `v0.2.0-${build}`, version: `0.2.0-${build}`, name, published_at: '2026-12-20T10:00:00Z', prerelease: false, url: `https://github.com/a/b/releases/tag/${build}`, body: '- <img src=x onerror=alert(1)><b>粗</b>\n' });
const NEWER = release('20261220.3', '新的一封');
const RUNNING = release('20261219.2', '正在用的');
const OLD = release('20261218.1', '旧的一封');

/** The page on build 20261219.2 with these releases saved, nothing read; `reachable`: GitHub answers a sync; the first `refused` reads find agentd down. */
async function mount(releases: ReleaseMailResponse['releases'], reachable = true, search = '&tab=updates', refused = 0, offline = !reachable) {
  const bridge = getBridge();
  const info = await bridge.app.info();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, version: '0.2.0', build: '20261219.2' });
  let read: string[] = [];
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (_method, path, body) => {
    if (path === '/release-mail/read' && refused-- > 0) return { status: 0, body: null, error: { code: 'offline' } };
    if (path === '/release-mail/read') read = [...read, ...(body as { ids: string[] }).ids];
    const sync = path === '/release-mail/sync' ? { ok: reachable, offline } : {};
    return { status: 200, body: { ...sync, releases, read, checked_at: releases.length > 0 ? '2026-12-20T12:00:00+00:00' : null } as never };
  });
  const client = createQueryClient();
  mountPage(InboxPage, `/?still=1${search}`, { client, toasts: true });
  return { request, client };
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
  // The list's title says the state in its own words, not the dimmed key's label.
  expect(screen.getAllByRole('status').find((s) => s.tagName === 'SPAN')!.textContent).toBe('已读完');
});

it('offers 下载更新 on a newer version only, and says why where the updater is not there', async () => {
  await mount([NEWER, RUNNING]);
  const action = vi.spyOn(getBridge().app, 'action').mockRejectedValue({ code: 'not_implemented', detail: 'check_updates' });
  const download = await screen.findByRole('button', { name: '下载更新' });
  await act(async () => void fireEvent.click(download));
  expect(action).toHaveBeenCalledWith('check_updates');
  expect(await screen.findByText('仅正式安装的应用支持检查更新')).toBeTruthy();
  action.mockRejectedValue({ code: 'internal', detail: 'Error: boom' });
  await act(async () => void fireEvent.click(download));
  expect(await screen.findByText('未能打开更新器：应用没有响应。请重启应用后再检查更新。')).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'ArrowDown' });
  expect(row('正在用的').getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: '下载更新' })).toBeNull();
  const open = vi.spyOn(getBridge().open, 'url');
  fireEvent.click(screen.getByRole('button', { name: '前往 GitHub' }));
  expect(open).toHaveBeenCalledWith(RUNNING.url);
});

it('offers the download on the newest mail alone, since the updater brings that version whichever mail is open', async () => {
  await mount([release('20261221.4', '最新的一封'), NEWER, RUNNING]);
  await screen.findByRole('button', { name: '下载更新' });
  fireEvent.click(row('新的一封'));
  expect(screen.queryByRole('button', { name: '下载更新' })).toBeNull();
});

it.each([[true, /现在连不上 GitHub/], [false, /更新记录没能读出或保存/]])('a look that failed says whether the network did it (offline: %s)', async (offline, why) => {
  await mount([RUNNING], false, '&tab=updates', 0, offline);
  await waitFor(() => expect(document.body.textContent).toMatch(why));
});

it('looks for new mails again by itself once agentd is back', async () => {
  const { app } = getBridge();
  const snap = await app.runtime();
  const followers: Array<(s: typeof snap) => void> = [];
  vi.spyOn(app, 'onRuntime').mockImplementation((f) => (followers.push(f), f(snap), () => {}));
  const { request, client } = await mount([RUNNING]);
  refetchFailedWhenAgentdUp(client, (f) => app.onRuntime(f));
  const answer = request.getMockImplementation()!;
  let up = false;
  request.mockImplementation(async (...a) => (up || a[1] !== '/release-mail/sync' ? answer(...a) : { status: 0, body: null, error: { code: 'offline' } }));
  await screen.findByText('正在用的', { selector: 'button *' });
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: '检查更新' })));
  const looks = () => request.mock.calls.filter(([, path]) => path === '/release-mail/sync').length;
  const asked = looks();
  up = true;
  for (const agentd_connection of ['offline', 'connected'] as const) await act(async () => followers.forEach((f) => f({ ...snap, agentd_connection })));
  await waitFor(() => expect(looks()).toBeGreaterThan(asked));
});

it('消息 lists a reminder that made no sound; reading it there clears it in the menu bar popover', async () => {
  const bridge = getBridge();
  // The newest opens by itself, so the reminder is the one after it.
  let recent = [{ id: 'announce-3', text: '另一条', at: 1_798_000_100, session_id: null, unread: false }, { id: 'announce-2', text: '提醒：开会', at: 1_798_000_000, session_id: null, unread: true }];
  const feeds: Array<[onEvent: (e: StreamEvent) => void, reload: () => void]> = [];
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb, reload) => (feeds.push([cb, reload]), () => {}));
  let hold: Promise<void> | undefined;
  const { request } = await mount([RUNNING], true, '');
  const other = request.getMockImplementation()!;
  request.mockImplementation(async (method, path, body, headers) => {
    if (!path.startsWith('/desktop/inbox')) return other(method, path, body, headers);
    if (method === 'GET') {
      const snapshot = { unread: null, recent };
      await hold;
      return { status: 200, body: snapshot as never };
    }
    recent = recent.map((m) => ({ ...m, unread: false }));
    act(() => feeds.forEach(([f]) => f({ event: 'inbox', id: null, data: JSON.stringify({ unread: null, recent }) })));
    return { status: 200, body: { session_id: null } as never };
  });
  render(<QueryClientProvider client={createQueryClient()}><ConsoleSlot state={null} presence={null} close={() => {}} /></QueryClientProvider>);
  const banner = () => screen.queryByRole('button', { name: /^消息：提醒：开会/ });
  await waitFor(() => expect(banner()).toBeTruthy());
  let release!: () => void;
  hold = new Promise((resolve) => (release = resolve));
  act(() => feeds.forEach(([, reload]) => reload()));
  fireEvent.click(await screen.findByRole('button', { name: /^提醒：开会/ }));
  await waitFor(() => expect(banner()).toBeNull());
  await act(async () => release());
  expect(banner()).toBeNull();
  expect(isNew('提醒：开会')).toBe(false);
});

it('a letter of hers opens under its own title and leads to the mailbox from the menu bar popover', async () => {
  const letter = { id: 'letter-2026', text: '生日快乐', at: 1793240000, session_id: null, unread: true, letter: '下雨天看的电影。\n\n祀' };
  vi.spyOn(getBridge().agentd, 'request').mockResolvedValue({ status: 200, body: { unread: null, recent: [{ ...letter, id: 'announce-9', text: '提醒：开会', letter: undefined, unread: false }, letter] } as never });
  const openMain = vi.spyOn(getBridge().window, 'openMain').mockImplementation(() => {});
  const popover = render(<QueryClientProvider client={createQueryClient()}><ConsoleSlot state={null} presence={null} close={() => {}} /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: /^消息：生日快乐/ }));
  await waitFor(() => expect(openMain).toHaveBeenCalled());
  const route = String(openMain.mock.calls[0]![0]);
  popover.unmount();
  mountPage(InboxPage, `/?still=1&${route.split('?')[1]}`, {});
  await screen.findByRole('heading', { name: '生日快乐' });
  expect(document.querySelector('[data-mail-text]')!.textContent).toBe(letter.letter);
});
