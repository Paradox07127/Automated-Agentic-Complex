// 角色页「设定」: its own game tab bar when standalone, the panel's bar on the character page; desktop-only sections say so; a failed mid-drag save stays on its row;
// a refused slider value, a reset during a save, the restart marker and the light pad's out-of-order answers.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterSettings } from '../../src/pages/character/CharacterSettings';
import { CharacterPage } from '../../src/pages/character/Page';
import type { CharTab } from '../../src/pages/character/sections';
import { setDevMode } from '../../src/shell/devMode';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

const client = () => createQueryClient();

function view(tab: CharTab, onTab = vi.fn(), toast = vi.fn()) {
  render(
    <QueryClientProvider client={client()}>
      <CharacterSettings tab={tab} offline={false} onRestart={vi.fn()} avatar={false} onTab={onTab} toast={toast} />
    </QueryClientProvider>,
  );
  return onTab;
}

function mountAt(component: RouteComponent, search = '') {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function character(search: string) {
  window.location.hash = `#/character?still=1${search}`;
  mountAt(CharacterPage, search);
  await screen.findByRole('navigation', { name: '角色分区' });
}

describe('CharacterSettings', () => {
  it('lists the pages that have rows in its tab bar and draws the render sections, 画质与性能 first and 场景 last', async () => {
    setDevMode(true);
    view('render');
    const menu = await screen.findByRole('tablist', { name: '设定' });
    expect(within(menu).getByRole('tab', { name: '行为' })).toBeTruthy();
    expect(within(menu).getByRole('tab', { name: '画面' }).getAttribute('aria-selected')).toBe('true');
    expect(within(menu).queryByRole('tab', { name: '场景' })).toBeNull();
    const secs = screen.getAllByRole('region').map((r) => [r.getAttribute('aria-label'), within(r).queryByText('仅桌面') !== null]);
    expect(secs).toEqual([
      ['画质与性能', false],
      ['主光与轮廓', false],
      ['阴影与景深', false],
      ['环境光', true],
      ['镜头', true],
      ['天气', true],
      ['场景', true],
    ]);
    expect(screen.getAllByText('舞蹈播放').length).toBeGreaterThan(0);
    expect(screen.queryByText('镜头、帧率、环境光和光线包裹只作用在桌面上的角色，预览不跟随')).toBeNull();
  });

  it('opens 调整镜头 from the camera section and toasts the shell\'s refusal', async () => {
    const action = vi.spyOn(getBridge().app, 'action').mockResolvedValueOnce().mockRejectedValueOnce(new Error('角色未显示或当前角色不支持调整镜头'));
    const toast = vi.fn();
    try {
      view('render', vi.fn(), toast);
      const btn = await screen.findByRole('button', { name: '调整镜头' });
      expect(within(btn.closest('section')!).getByText('仅桌面')).toBeTruthy();
      fireEvent.click(btn);
      await waitFor(() => expect(action).toHaveBeenCalledWith('adjust_camera'));
      expect(toast).not.toHaveBeenCalled();
      fireEvent.click(btn);
      await waitFor(() => expect(toast).toHaveBeenCalledWith('角色未显示或当前角色不支持调整镜头', expect.anything()));
    } finally {
      action.mockRestore();
    }
  });

  it('counts the changed rows of the page, dots the tabs with changes, and puts the page back with 恢复原作', async () => {
    setDevMode(false);
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      view('render');
      const bar = await screen.findByRole('tablist', { name: '设定' });
      fireEvent.keyDown(screen.getByRole('slider', { name: '主光方向' }), { key: 'ArrowUp' });
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 }));
      fireEvent.click(within(screen.getByRole('radiogroup', { name: '景深效果' })).getByRole('radio', { name: '仅近景启用' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.dof': 'closeup' }));
      await waitFor(() => expect(screen.getByText('已修改').parentElement?.textContent).toContain('已修改2/ 22 项'));
      expect(within(bar).getByRole('tab', { name: '画面（有改动）' }).querySelector('[class*="draft"]')).not.toBeNull();
      expect(within(bar).getByRole('tab', { name: '行为' }).querySelector('[class*="draft"]')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '恢复本页默认' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightPitch': 0, 'rnd.dof': 'off' }));
      await waitFor(() => expect(screen.getByText('已修改').parentElement?.textContent).toContain('已修改0/ 22 项'));
    } finally {
      save.mockRestore();
    }
  });

  it('draws the behavior rows and asks for another page through onTab', async () => {
    const onTab = view('behavior');
    const menu = await screen.findByRole('tablist', { name: '设定' });
    expect(screen.getAllByText('允许坐在窗口顶部').length).toBeGreaterThan(0);
    fireEvent.click(within(menu).getByRole('tab', { name: '画面' }));
    expect(onTab).toHaveBeenCalledWith('render');
  });

  it('draws no barcode at the end of its rows', async () => {
    view('behavior');
    await screen.findByRole('tablist', { name: '设定' });
    expect(document.querySelectorAll('[id^="set-"]').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('[id^="set-"] [data-stub="Barcode"]')).toHaveLength(0);
  });

  it('draws the three quality rows on 画面 even outside developer mode, without DEV', async () => {
    setDevMode(false);
    view('render');
    await screen.findByRole('tablist', { name: '设定' });
    for (const id of ['rnd.aa', 'rnd.size', 'rnd.shadow']) {
      await waitFor(() => expect(document.getElementById(`set-${id}`)).not.toBeNull());
      expect(document.getElementById(`set-${id}`)!.querySelector('[data-stub="DevMark"]')).toBeNull();
    }
    cleanup();
    setDevMode(true);
    view('render');
    for (const id of ['rnd.aa', 'rnd.size', 'rnd.shadow']) {
      await waitFor(() => expect(document.getElementById(`set-${id}`)).not.toBeNull());
      expect(document.getElementById(`set-${id}`)!.querySelector('[data-stub="DevMark"]')).toBeNull();
    }
    expect(document.getElementById('set-rnd.fps')!.querySelector('[data-stub="DevMark"]')).toBeNull();
  });

  it('saves a dragged slider without toasts and toasts once for the value it is released at', async () => {
    const toast = vi.fn();
    view('render', vi.fn(), toast);
    const yaw = await screen.findByRole('slider', { name: '水平旋转' });
    const save = vi.spyOn(getBridge().settings, 'save');
    const drag = async (values: string[]) => {
      fireEvent.pointerDown(yaw);
      for (const v of values) fireEvent.change(yaw, { target: { value: v } });
      await new Promise((r) => setTimeout(r, 60));
      fireEvent.pointerUp(window);
    };
    try {
      await drag(['10', '20', '30.5']);
      expect(save.mock.calls.length).toBeGreaterThan(1);
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      expect(save).toHaveBeenLastCalledWith({ 'rnd.yaw': 30.5 });
      expect(toast.mock.calls[0]![0]).toBe('已保存 │ 立即生效');
      save.mockRejectedValue(new Error('down'));
      await drag(['40', '50']);
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
      expect(save).toHaveBeenLastCalledWith({ 'rnd.yaw': 50 });
      expect(toast.mock.calls[1]![0]).toBe('未能保存「水平旋转」：应用设置服务无响应');
      await new Promise((r) => setTimeout(r, 60));
      expect(toast).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
    }
  });

  it('writes a save that fails mid-drag on its row, and clears it once a save of the row goes through', async () => {
    const toast = vi.fn();
    view('render', vi.fn(), toast);
    const yaw = await screen.findByRole('slider', { name: '水平旋转' });
    const row = document.getElementById('set-rnd.yaw')!;
    const save = vi.spyOn(getBridge().settings, 'save').mockRejectedValue(new Error('down'));
    fireEvent.pointerDown(yaw);
    fireEvent.change(yaw, { target: { value: '10' } });
    expect(await within(row).findByText('未能保存「水平旋转」：应用设置服务无响应')).toBeTruthy();
    expect(toast).not.toHaveBeenCalled();
    save.mockRestore();
    fireEvent.pointerUp(window);
    await waitFor(() => expect(within(row).queryByText('未能保存「水平旋转」：应用设置服务无响应')).toBeNull());
    expect(toast).toHaveBeenCalledWith('已保存 │ 立即生效');
  });

  it('R20-12: puts a slider back on the stored value when the shell refuses the value it was moved to', async () => {
    const toast = vi.fn();
    view('render', vi.fn(), toast);
    const pitch = (await screen.findByRole('slider', { name: '俯仰角度' })) as HTMLInputElement;
    const stored = pitch.value;
    const save = vi.spyOn(getBridge().settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'refused' });
    try {
      fireEvent.change(pitch, { target: { value: '15' } });
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.pitch': 15 }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith('未能保存「俯仰角度」：桌面端没有接受这次修改', expect.anything()));
      await waitFor(() => expect(pitch.value).toBe(stored));
    } finally {
      save.mockRestore();
    }
  });

  it('R20-11: greys 恢复原作 while a row save is out, so the reset cannot miss that row', async () => {
    setDevMode(false);
    view('render');
    await screen.findByRole('tablist', { name: '设定' });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '景深效果' })).getByRole('radio', { name: '仅近景启用' }));
    const reset = () => screen.getByRole('button', { name: '恢复本页默认' }) as HTMLButtonElement;
    await waitFor(() => expect(reset().getAttribute('aria-disabled')).toBeNull());
    let done!: (r: { restart: 'none'; notApplied: string[] }) => void;
    const save = vi.spyOn(getBridge().settings, 'save').mockReturnValueOnce(new Promise((r) => (done = r)));
    try {
      fireEvent.keyDown(screen.getByRole('slider', { name: '主光方向' }), { key: 'ArrowUp' });
      expect(save).toHaveBeenCalledTimes(1);
      expect(reset().getAttribute('aria-disabled')).toBe('true');
      await act(async () => done({ restart: 'none', notApplied: [] }));
      expect(reset().getAttribute('aria-disabled')).toBeNull();
    } finally {
      save.mockRestore();
    }
  });

  it('R20-11: drops a restart row\'s 重启后生效 once the runtime reports her running again after the save', async () => {
    let push: (s: RuntimeSnapshot) => void = () => {};
    const on = vi.spyOn(getBridge().app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    try {
      view('behavior');
      fireEvent.click(await screen.findByRole('switch', { name: '头发与衣物物理模拟' }));
      const tag = () => document.getElementById('set-beh.physics')!.querySelector('[data-stub="EffectTag"]')!;
      await waitFor(() => expect(tag().getAttribute('data-pending')).toBe('true'));
      const s = await getBridge().app.runtime();
      const avatar = (state: RuntimeSnapshot['processes']['avatar']['state']) => push({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state } } });
      await act(async () => avatar('running'));
      expect(tag().getAttribute('data-pending')).toBe('true');
      await act(async () => avatar('starting'));
      expect(tag().getAttribute('data-pending')).toBe('true');
      await act(async () => avatar('running'));
      expect(tag().getAttribute('data-pending')).toBeNull();
    } finally {
      on.mockRestore();
    }
  });

  it('sends 主光方向 going back to the saved cell while another cell saves, and the older answer does not land over it', async () => {
    setDevMode(false);
    view('render');
    const ball = await screen.findByRole('slider', { name: '主光方向' });
    const saved = '水平 0°，俯仰 0°';
    expect(ball.getAttribute('aria-valuetext')).toBe(saved);
    let done!: (r: { restart: 'none'; notApplied: string[] }) => void;
    const save = vi.spyOn(getBridge().settings, 'save').mockReturnValueOnce(new Promise((r) => (done = r)));
    try {
      fireEvent.keyDown(ball, { key: 'ArrowUp' });
      fireEvent.keyDown(ball, { key: 'ArrowDown' });
      expect(save).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(ball.getAttribute('aria-valuetext')).toBe(saved));
      await act(async () => done({ restart: 'none', notApplied: [] }));
      expect(ball.getAttribute('aria-valuetext')).toBe(saved);
    } finally {
      save.mockRestore();
    }
  });
});

describe('角色 page 设定 view', () => {
  it('/character?tab=render names the 设定 pages in the panel tab bar, without its own menu', async () => {
    await character('&tab=render');
    const bar = await screen.findByRole('tablist', { name: '角色页签' });
    expect(within(bar).getAllByRole('tab').map((t) => t.getAttribute('data-tab'))).toEqual(['behavior', 'render']);
    expect(within(bar).getByRole('tab', { name: /^画面/ }).getAttribute('aria-selected')).toBe('true');
    await screen.findByRole('slider', { name: '水平旋转' });
    expect(screen.queryByRole('tablist', { name: '设定' })).toBeNull();
    expect(document.querySelector('[data-character-preview]')).not.toBeNull();
  });

  it('/character has no 设定 menu', async () => {
    await character('');
    expect(screen.queryByRole('tablist', { name: '设定' })).toBeNull();
  });
});

describe('展示台 follows the character', () => {
  it('shows only for a character whose package has showcase data', async () => {
    view('render');
    await waitFor(() => expect(screen.getByRole('switch', { name: '展示台' })).toBeTruthy());
    cleanup();
    await getBridge().character.switchTo('voice_a');
    try {
      view('render');
      await waitFor(() => expect(screen.getAllByRole('switch').length).toBeGreaterThan(0));
      expect(screen.queryByRole('switch', { name: '展示台' })).toBeNull();
    } finally {
      await getBridge().character.switchTo('si');
    }
  });
});
