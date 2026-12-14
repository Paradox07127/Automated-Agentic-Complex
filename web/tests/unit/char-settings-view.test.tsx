// 设置 › 行为 / 画面 (the rows the character page's 设定 had): the render sections in order; a failed mid-drag save stays on its row;
// a refused slider value, a reset during a save, the restart marker and the light pad's out-of-order answers.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import type { CharTab } from '../../src/pages/character/sections';
import { gameControl } from '../../src/pages/character/settings';
import type { SchemaRow } from '../../src/pages/settings/native';
import { SettingsCtx, type PageReset, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';
import { Btn } from '../../src/ui';
import { setDevMode } from '../../src/shell/devMode';
import { toast as shellToast } from '../../src/shell/toast';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const toast = vi.mocked(shellToast);

beforeEach(() => {
  localStorage.clear();
  toast.mockClear();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
  localStorage.clear();
  window.location.hash = '';
});

const client = () => createQueryClient();
// Sliders throttle and hold their sends on setTimeout; cases about that timing run this clock by hand.
const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** The settings page's bottom bar as far as the group hands it 恢复本页默认（N）. */
function Bar({ tab }: { tab: CharTab }) {
  const [reset, setPageReset] = useState<PageReset | null>(null);
  return (
    <SettingsCtx.Provider value={{ setPageReset } as unknown as SettingsCtxValue}>
      <CharGroup tab={tab} />
      {reset && (
        <Btn size="sm" disabled={reset.busy} onClick={reset.run}>
          {`恢复本页默认（${reset.n}）`}
        </Btn>
      )}
    </SettingsCtx.Provider>
  );
}

function view(tab: CharTab) {
  render(
    <QueryClientProvider client={client()}>
      <Bar tab={tab} />
    </QueryClientProvider>,
  );
}

const resetBtn = () => screen.queryByRole('button', { name: /^恢复本页默认/ }) as HTMLButtonElement | null;

describe('CharGroup', () => {
  it('draws the render sections, 画质与性能 first with 角色大小 atop it and 场景 last', async () => {
    setDevMode(true);
    view('render');
    await screen.findByRole('switch', { name: '景深效果' });
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['画质与性能', '主光与轮廓', '阴影与景深', '镜头', '天气', '场景']);
    expect(screen.getAllByRole('region')[0]!.querySelector('[data-stub="SRow"]')!.id).toBe('set-look-scale');
    expect(screen.queryByText('舞蹈播放')).toBeNull();
    expect(screen.queryByText('镜头、帧率、环境光和光线包裹只作用在桌面上的角色，预览不跟随')).toBeNull();
  });

  it('opens 调整镜头 from the camera section and toasts the shell\'s refusal', async () => {
    const action = vi.spyOn(getBridge().app, 'action').mockResolvedValueOnce().mockRejectedValueOnce({ code: 'failed', detail: '角色未显示或当前角色不支持调整镜头' });
    try {
      view('render');
      const btn = await screen.findByRole('button', { name: '调整镜头' });
      fireEvent.click(btn);
      await waitFor(() => expect(action).toHaveBeenCalledWith('adjust_camera'));
      expect(toast).not.toHaveBeenCalled();
      fireEvent.click(btn);
      await waitFor(() => expect(toast).toHaveBeenCalledWith('调整镜头未完成：角色未显示或当前角色不支持调整镜头', expect.anything()));
    } finally {
      action.mockRestore();
    }
  });

  it('hands the bar 恢复本页默认 with the changed rows\' count, puts the group back with it, and takes it back once none is changed', async () => {
    setDevMode(false);
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      view('render');
      await screen.findByRole('switch', { name: '景深效果' });
      expect(resetBtn()).toBeNull();
      fireEvent.keyDown(screen.getByRole('slider', { name: '主光方向' }), { key: 'ArrowUp' });
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 }));
      fireEvent.click(screen.getByRole('switch', { name: '景深效果' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.dof': 'closeup' }));
      await waitFor(() => expect(resetBtn()?.textContent).toBe('恢复本页默认（2）'));
      fireEvent.click(resetBtn()!);
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightPitch': 0, 'rnd.dof': 'off' }));
      await waitFor(() => expect(resetBtn()).toBeNull());
    } finally {
      save.mockRestore();
    }
  });

  it('undoes a 画质总档 change with all rows the tier wrote, in one save', async () => {
    view('render');
    fireEvent.click(await screen.findByRole('button', { name: '画质总档' }));
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      fireEvent.click(await screen.findByRole('option', { name: /^低/ }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.quality': 'low' }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), { action: expect.objectContaining({ label: '撤销' }) }));
      const undo = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action;
      undo.onClick();
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.quality': 'high', 'rnd.aa': 'taa', 'rnd.shadow': '1024', 'rnd.ground': 'cast', 'rnd.sharpen': 0,
        'rnd.scale': 1, 'rnd.detail': '100', 'rnd.texLimit': '0', 'rnd.bloom': true, 'rnd.particles': true, 'rnd.lights': true, 'rnd.selfShadow': true }));
    } finally {
      save.mockRestore();
    }
  });

  it('draws the behavior rows; a restart row says so in its ⓘ, without the ⟳角色 tag until a save waits', async () => {
    view('behavior');
    expect((await screen.findAllByText('允许坐在窗口顶部')).length).toBeGreaterThan(0);
    const physics = document.getElementById('set-beh.physics')!;
    expect(physics.querySelector('[data-stub="EffectTag"]')).toBeNull();
    expect(physics.textContent).toContain('修改后须重启角色生效');
  });

  it('draws the quality rows on 画面 even outside developer mode, without DEV', async () => {
    setDevMode(false);
    view('render');
    for (const id of ['rnd.aa', 'rnd.shadow']) {
      await waitFor(() => expect(document.getElementById(`set-${id}`)).not.toBeNull());
      expect(document.getElementById(`set-${id}`)!.querySelector('[data-stub="DevMark"]')).toBeNull();
    }
    cleanup();
    setDevMode(true);
    view('render');
    for (const id of ['rnd.aa', 'rnd.shadow']) {
      await waitFor(() => expect(document.getElementById(`set-${id}`)).not.toBeNull());
      expect(document.getElementById(`set-${id}`)!.querySelector('[data-stub="DevMark"]')).toBeNull();
    }
    expect(document.getElementById('set-rnd.fps')!.querySelector('[data-stub="DevMark"]')).toBeNull();
  });

  it('saves a dragged slider without toasts and toasts once for the value it is released at', async () => {
    fakeClock();
    view('render');
    await tick(0);
    const yaw = screen.getByRole('slider', { name: '水平旋转' });
    const save = vi.spyOn(getBridge().settings, 'save');
    const drag = async (values: string[]) => {
      fireEvent.pointerDown(yaw);
      for (const v of values) fireEvent.change(yaw, { target: { value: v } });
      await tick(60);
      fireEvent.pointerUp(window);
    };
    try {
      await drag(['10', '20', '30.5']);
      expect(save.mock.calls.length).toBeGreaterThan(1);
      await tick(0);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenLastCalledWith({ 'rnd.yaw': 30.5 });
      expect(toast.mock.calls[0]![0]).toBe('已保存 │ 立即生效');
      save.mockRejectedValue(new Error('down'));
      await drag(['40', '50']);
      await tick(0);
      expect(toast).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenLastCalledWith({ 'rnd.yaw': 50 });
      expect(toast.mock.calls[1]![0]).toBe('未能保存「水平旋转」：应用设置服务无响应');
      await tick(60);
      expect(toast).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
    }
  });

  it('writes a save that fails mid-drag on its row, and clears it once a save of the row goes through', async () => {
    view('render');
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
    expect(toast).toHaveBeenCalledWith('已保存 │ 立即生效', { action: expect.objectContaining({ label: '撤销' }) });
  });

  it('puts a slider back on the stored value when the shell refuses the value it was moved to', async () => {
    view('render');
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

  it('greys 恢复原作 while a row save is out, so the reset cannot miss that row', async () => {
    setDevMode(false);
    view('render');
    fireEvent.click(await screen.findByRole('switch', { name: '景深效果' }));
    const reset = () => resetBtn()!;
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

  it('drops a restart row\'s 重启后生效 once the runtime reports her running again after the save', async () => {
    let push: (s: RuntimeSnapshot) => void = () => {};
    const on = vi.spyOn(getBridge().app, 'onRuntime').mockImplementation((cb) => {
      push = cb;
      return () => {};
    });
    try {
      view('behavior');
      fireEvent.click(await screen.findByRole('switch', { name: '头发与衣物物理模拟' }));
      // The ⟳角色 tag shows only while the row waits; that it needs a restart is in the row's ⓘ.
      const tag = () => document.getElementById('set-beh.physics')!.querySelector('[data-stub="EffectTag"]');
      await waitFor(() => expect(tag()?.getAttribute('data-pending')).toBe('true'));
      const s = await getBridge().app.runtime();
      const avatar = (state: RuntimeSnapshot['processes']['avatar']['state']) => push({ ...s, processes: { ...s.processes, avatar: { ...s.processes.avatar, state } } });
      await act(async () => avatar('running'));
      expect(tag()?.getAttribute('data-pending')).toBe('true');
      await act(async () => avatar('starting'));
      expect(tag()?.getAttribute('data-pending')).toBe('true');
      await act(async () => avatar('running'));
      expect(tag()).toBeNull();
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

describe('展示台 follows the character', () => {
  it('shows only for a character whose package has showcase data', async () => {
    view('render');
    await waitFor(() => expect(screen.getByRole('switch', { name: '展示台' })).toBeTruthy());
    cleanup();
    await getBridge().character.switchTo('voice_a');
    view('render');
    await waitFor(() => expect(screen.getAllByRole('switch').length).toBeGreaterThan(0));
    expect(screen.queryByRole('switch', { name: '展示台' })).toBeNull();
  });
});

describe('a slider row that reloads her', () => {
  const row = { id: 'rnd.sharpen', label: '锐化', kind: 'slider', min: 0, max: 1, step: 0.05, format: 'percent', default: 0, restart: 'avatar' } as SchemaRow;
  it('sends nothing while a pointer drags it and once on release', async () => {
    fakeClock();
    const send = vi.fn(async () => true);
    render(<>{gameControl(row, 0, false, send)}</>);
    const slider = screen.getByRole('slider', { name: '锐化' });
    fireEvent.pointerDown(slider);
    for (const v of ['10', '20', '35']) fireEvent.change(slider, { target: { value: v } });
    await tick(1000);
    expect(send).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    expect(send.mock.calls).toEqual([[0.35, false]]);
  });

  it('sends the keyboard\'s steps once, on keyup or after a short pause', async () => {
    fakeClock();
    const send = vi.fn(async () => true);
    render(<>{gameControl(row, 0, false, send)}</>);
    const slider = screen.getByRole('slider', { name: '锐化' });
    for (let i = 0; i < 3; i++) fireEvent.keyDown(slider, { key: 'ArrowRight' });
    await tick(80);
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyUp(slider, { key: 'ArrowRight' });
    expect(send.mock.calls).toEqual([[0.15, false]]);
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    await tick(2000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual([0.2, false]);
  });
});
