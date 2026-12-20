import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';
import { pluginsOn, pluginsReset } from './plugins';

async function mount(search = '&pane=motion') {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('tablist', { name: '角色页签' });
  await screen.findByRole('tabpanel');
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const tab = (name: string) => within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name });
const panel = () => screen.getByRole('tabpanel');
const pane = (router: Awaited<ReturnType<typeof mount>>) => new URLSearchParams(router.state.location.searchStr).get('pane');

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('角色页 · MMD', () => {
  it('视频动捕 holds the video capture; with its plug-in off it offers 去开启 and reads nothing', async () => {
    const read = vi.spyOn(window.agenticComplex!.services, 'read');
    await mount('&pane=mmd&view=mocap');
    expect(tab('视频动捕').getAttribute('aria-selected')).toBe('true');
    expect(await within(panel()).findByRole('button', { name: /前往开启/ })).toBeTruthy();
    expect(screen.queryByRole('group', { name: '桌面演出' })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    cleanup();
    pluginsOn('motion_capture');
    const up = { mode: 'url' as const, url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' };
    read.mockResolvedValue({ tts: up, tts_api: up, tts_openai: up, tts_breeze: up, motion: up, mocap: up, llm: up });
    await mount('&pane=mmd');
    await click(tab('视频动捕'));
    expect(await within(panel()).findByRole('radiogroup', { name: '视频来源' })).toBeTruthy();
    for (const name of ['3D 手指', '表情与眼神', '二次元修正']) expect(within(panel()).getByRole('switch', { name })).toBeTruthy();
  });
});

describe('角色页 · 页签', () => {
  it('asks before 动作编排 drops unsaved motion switches, then opens it over the whole page', async () => {
    const router = await mount('&demo=ok&pane=motion');
    expect((await screen.findByText(/已修改/)).textContent).toContain('已修改 2 项');
    await click(screen.getByRole('button', { name: '动作编排' }));
    const ask = await screen.findByRole('dialog', { name: '放弃未保存的动作开关？' });
    expect(ask.textContent).toContain('打开动作编排将丢失这些更改');
    expect(pane(router)).toBe('motion');
    await click(within(ask).getByRole('button', { name: '放弃并前往' }));
    await waitFor(() => expect(pane(router)).toBe('chain'));
    expect(await screen.findByRole('group', { name: '动作图' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: '角色页签' })).toBeNull();
  });
});
