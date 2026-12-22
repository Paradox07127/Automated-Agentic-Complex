// A character's own memory: `owner` on the domain fact, `GET /memory?owner=` in the fake bridge, and the page reading it from its address.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { v31Id } from '../../src/mock/fixtures/ids';
import { MemoryPage } from '../../src/pages/memory/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsOn('light_ai');
  Element.prototype.scrollIntoView = vi.fn();
  delete window.agenticComplex;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  window.location.hash = '';
});

describe('memory owner › page', () => {
  function mount(query: string, withToast = false) {
    const at = `?still=1&view=about${query}`;
    window.location.hash = `#/memory${at}`;
    const root = createRootRoute({ component: MemoryPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/${at}`] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
        {withToast && <ToastHost />}
      </QueryClientProvider>,
    );
    return router;
  }

  it.each([
    ['&owner=si', '?owner=character%3Asi', '导出 祀 的记忆'],
    // Searching opens the list instead of the inbox. It must not restrict the global export.
    ['&q=小林', '', '导出全部记忆'],
  ])('reads and exports the same scope for %s', async (query, scope, label) => {
    const bridge = getBridge();
    const reads = vi.spyOn(bridge.agentd, 'request');
    const save = vi.spyOn(bridge.files, 'saveAgentdExport').mockResolvedValue(true);
    mount(query);
    if (scope) {
      const visible = () => [...document.querySelectorAll('[data-fact]')].map((row) => row.getAttribute('data-fact')).sort();
      await waitFor(() => expect(visible()).toEqual([v31Id('o1'), v31Id('o2')]));
    } else {
      await screen.findByText('小林');
    }
    fireEvent.click(screen.getByText('管理'));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(save.mock.calls.map(([file]) => file.path)).toEqual([`/memory/export${scope}`]);
    const paths = reads.mock.calls.filter(([m, p]) => m === 'GET' && /^\/memory(\?|$)/.test(p)).map(([, p]) => p);
    expect(new Set(paths)).toEqual(new Set([`/memory${scope}`]));
  });

  it.each([
    ['&owner=si', { owner: 'character:si' }],
    ['', {}],
  ])('新增 in the view %s saves the fact for that view', async (query, owner) => {
    const bridge = getBridge();
    const spy = vi.spyOn(bridge.agentd, 'request');
    mount(`${query}&q=小林`);
    fireEvent.click(await screen.findByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    fireEvent.change(within(pop).getByRole('textbox', { name: '内容' }), { target: { value: '只喝热水' } });
    fireEvent.click(within(pop).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(spy.mock.calls.filter(([m, p]) => m === 'POST' && p === '/memory/facts').map(([, , b]) => b)).toEqual([{ text: '只喝热水', kind: 'preference', ...owner }]));
  });

  it('says in words why a fact for a character that is gone was not saved', async () => {
    const bridge = getBridge();
    const get = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
      method === 'POST' && path === '/memory/facts' ? Promise.resolve({ status: 400, body: { error: 'unknown_character' }, error: { code: 'unknown_character' } }) : get(method as 'GET', path, body)) as typeof bridge.agentd.request);
    mount('&owner=si&q=小林', true);
    fireEvent.click(await screen.findByRole('button', { name: /^新增/ }));
    const pop = await screen.findByRole('dialog', { name: '新增一条记忆' });
    fireEvent.change(within(pop).getByRole('textbox', { name: '内容' }), { target: { value: '只喝热水' } });
    fireEvent.click(within(pop).getByRole('button', { name: '保存' }));
    const line = await screen.findByText(/^未能保存：/);
    expect(line.textContent).toContain('已不在角色列表中');
    expect(line.textContent).not.toContain('unknown_character');
  });

  it('clears only the selected character’s facts after confirmation', async () => {
    const bridge = getBridge();
    const get = bridge.agentd.request.bind(bridge.agentd);
    // the DELETE is answered here so the mock module keeps her rows for the next case
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string) =>
      method === 'GET' ? get('GET', path) : Promise.resolve({ status: 200, body: { facts_deleted: 2, history_deleted: 0 } })) as typeof bridge.agentd.request);
    mount('&owner=si', true);
    await waitFor(() => expect(document.querySelectorAll('[data-fact]').length).toBe(2));
    fireEvent.click(screen.getByText('管理'));
    fireEvent.click(await screen.findByRole('menuitem', { name: /清空记忆/ }));
    const ask = await screen.findByRole('alertdialog', { name: '清空「祀」的专属记忆？' });
    expect(ask.querySelector('b.num')?.textContent).toBe('2');
    expect(spy.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    fireEvent.change(within(ask).getByRole('textbox', { name: '输入删除确认' }), { target: { value: '删除' } });
    fireEvent.click(within(ask).getByRole('button', { name: '清空' }));
    expect(await screen.findByText('已清空 祀 的 2 条记忆')).toBeTruthy();
    expect(spy.mock.calls.filter(([m]) => m === 'DELETE').map(([, p]) => p)).toEqual(['/memory?scope=character_facts&character=si']);
    expect(screen.queryByText(/称呼和生日保留/)).toBeNull();
  });

  it('closes an open 清空 when the address drops the character, so it cannot clear everyone', async () => {
    const bridge = getBridge();
    const get = bridge.agentd.request.bind(bridge.agentd);
    const spy = vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string) =>
      method === 'GET' ? get('GET', path) : Promise.resolve({ status: 200, body: { facts_deleted: 2, history_deleted: 0 } })) as typeof bridge.agentd.request);
    const router = mount('&owner=si');
    await waitFor(() => expect(document.querySelectorAll('[data-fact]').length).toBe(2));
    fireEvent.click(screen.getByText('管理'));
    fireEvent.click(await screen.findByRole('menuitem', { name: /清空记忆/ }));
    const ask = await screen.findByRole('alertdialog', { name: '清空「祀」的专属记忆？' });
    fireEvent.change(within(ask).getByRole('textbox', { name: '输入删除确认' }), { target: { value: '删除' } });
    await act(async () => router.history.push('/?still=1&view=about'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(spy.mock.calls.filter(([m]) => m === 'DELETE')).toEqual([]);
  });
});
