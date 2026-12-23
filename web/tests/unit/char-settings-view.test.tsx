import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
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

/** The settings page's foot as far as the group hands it 恢复这一页的默认值, with the count of rows it puts back while any is changed;
 *  its white card is confirmed at once. */
function Bar({ tab }: { tab: CharTab }) {
  const [reset, setPageReset] = useState<PageReset | null>(null);
  const model = { ask: (c: { onConfirm: () => void }) => c.onConfirm(), value: () => undefined };
  return (
    <SettingsCtx.Provider value={{ setPageReset, model } as unknown as SettingsCtxValue}>
      <CharGroup tab={tab} />
      {reset && reset.n > 0 && (
        <Btn size="sm" disabled={reset.busy} onClick={reset.run}>
          {`恢复这一页的默认值（${reset.n}）`}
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

const resetBtn = () => screen.queryByRole('button', { name: /^恢复这一页的默认值/ }) as HTMLButtonElement | null;

describe('CharGroup', () => {
  it('hands the foot 恢复这一页的默认值 with the changed rows\' count, puts the group back with it, and takes it back once none is changed', async () => {
    setDevMode(false);
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      view('render');
      await screen.findByRole('switch', { name: '自动近景切换' });
      expect(resetBtn()).toBeNull();
      fireEvent.keyDown(screen.getByRole('slider', { name: '主光方向' }), { key: 'ArrowUp' });
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightYaw': 0, 'rnd.lightPitch': 1 }));
      fireEvent.click(screen.getByRole('switch', { name: '自动近景切换' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.closeup': 'session' }));
      await waitFor(() => expect(resetBtn()?.textContent).toBe('恢复这一页的默认值（2）'));
      fireEvent.click(resetBtn()!);
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.lightPitch': 0, 'rnd.closeup': 'off' }));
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

  it('puts 画质总档 back too when the change of one row of its tier is undone', async () => {
    view('render');
    const bloom = await screen.findByRole('switch', { name: '泛光' });
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      fireEvent.click(bloom);
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.bloom': false }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), { action: expect.objectContaining({ label: '撤销' }) }));
      (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick();
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.bloom': true, 'rnd.quality': 'high' }));
    } finally {
      save.mockRestore();
    }
  });

  it('undoes one row of the tier alone when another row of the tier has changed since, so that change stays', async () => {
    view('render');
    const bloom = await screen.findByRole('switch', { name: '泛光' });
    const save = vi.spyOn(getBridge().settings, 'save');
    try {
      fireEvent.click(bloom);
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), { action: expect.objectContaining({ label: '撤销' }) }));
      const undoBloom = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick;
      toast.mockClear();
      fireEvent.click(screen.getByRole('switch', { name: '角色粒子特效' }));
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.particles': false }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), expect.anything()));
      undoBloom();
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.bloom': true }));
    } finally {
      save.mockRestore();
    }
  });

  it('puts a slider back on the stored value when the shell refuses the value it was moved to', async () => {
    view('render');
    const pitch = (await screen.findByRole('slider', { name: '镜头缩放' })) as HTMLInputElement;
    const stored = pitch.value;
    const save = vi.spyOn(getBridge().settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], error: 'refused' });
    try {
      fireEvent.change(pitch, { target: { value: '150' } });
      await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.zoom': 1.5 }));
      await waitFor(() => expect(toast).toHaveBeenCalledWith('未能保存「镜头缩放」：桌面端没有接受这次修改', expect.anything()));
      await waitFor(() => expect(pitch.value).toBe(stored));
    } finally {
      save.mockRestore();
    }
  });

  it('greys 恢复原作 while a row save is out, so the reset cannot miss that row', async () => {
    setDevMode(false);
    view('render');
    fireEvent.click(await screen.findByRole('switch', { name: '自动近景切换' }));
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

describe('a settings slider', () => {
  const row = { id: 'rnd.sharpen', label: '锐化', kind: 'slider', min: 0, max: 1, step: 0.05, format: 'percent', default: 0, restart: 'avatar' } as SchemaRow;
  const slider = () => screen.getByRole('slider', { name: '锐化' });

  it('sends what still waits when the page is left', async () => {
    fakeClock();
    const send = vi.fn(async () => true);
    render(<>{gameControl(row, 0, false, send)}</>);
    fireEvent.change(slider(), { target: { value: '20' } });
    cleanup();
    expect(send.mock.calls).toEqual([[0.2]]);
    await tick(1000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('a settings dropdown', () => {
  const row = (labels: string[]) =>
    ({ id: 'rnd.preset', label: '画质', kind: 'select', default: '0', restart: 'avatar', options: labels.map((label, i) => ({ value: String(i), label })) }) as SchemaRow;
  const width = () => (screen.getByRole('button', { name: '画质' }).closest('[data-stub="Select"]') as HTMLElement).style.width;

  it('is as wide as the settings page\'s dropdowns, and wider where its longest label would be cut', () => {
    render(<>{gameControl(row(['Low', 'Medium', 'High (Detailed shadows)', 'Ultra']), '2', false, async () => true)}</>);
    expect(width()).toBe('220px');
    cleanup();
    render(<>{gameControl(row(['低', '中', '高', '最高（スーパーサンプリング）']), '3', false, async () => true)}</>);
    expect(width()).toBe('229px');
  });
});
