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
const saved = vi.fn();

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
  const model = { ask: (c: { onConfirm: () => void }) => c.onConfirm(), value: () => undefined, flash: saved, ok: null };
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
  it('keeps her clear of the main window while it is open, and lets go once it is closed', async () => {
    const keep = vi.spyOn(getBridge().avatar, 'keepClearOfMain');
    view('render');
    await screen.findByRole('region', { name: '画质与性能' });
    expect(keep.mock.lastCall).toEqual([true]);
    cleanup();
    expect(keep.mock.lastCall).toEqual([false]);
  });

  it.each([
    [{ error: 'write_failed' }, /^未能保存「泛光」：没能写入设置文件，这次修改没有保存.*关掉正在使用 config\.json 的程序/],
    [{ error: 'refused', message: '「⌘M」已用于「静音」' }, /^未能保存「泛光」：「⌘M」已用于「静音」$/],
  ])('keeps the saved value and says why when a save is refused: %o', async (refusal, words) => {
    vi.spyOn(getBridge().settings, 'save').mockResolvedValue({ restart: 'none', notApplied: [], ...refusal });
    view('render');
    const bloom = await screen.findByRole('switch', { name: '泛光' });
    fireEvent.click(bloom);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(words), expect.anything()));
    expect(bloom.getAttribute('aria-checked')).toBe('true');
  });

  it('shows no made-up values while they cannot be read', async () => {
    vi.spyOn(getBridge().settings, 'read').mockRejectedValue({ code: 'config_unreadable', detail: 'config.json' });
    view('render');
    await waitFor(() => expect(document.querySelector('[data-stub="Skel"][data-still]')).toBeTruthy());
    expect(screen.queryByRole('switch', { name: '泛光' })).toBeNull();
  });

  it('hands the foot 恢复这一页的默认值 with the changed rows\' count, puts the group back with it, and takes it back once none is changed', async () => {
    setDevMode(false);
    const save = vi.spyOn(getBridge().settings, 'save');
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
  });

  it('undoes a 画质总档 change with all rows the tier wrote, in one save', async () => {
    view('render');
    fireEvent.click(await screen.findByRole('button', { name: '画质总档' }));
    const save = vi.spyOn(getBridge().settings, 'save');
    fireEvent.click(await screen.findByRole('option', { name: /^低/ }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.quality': 'low' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), { action: expect.objectContaining({ label: '撤销' }) }));
    const undo = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action;
    undo.onClick();
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.quality': 'high', 'rnd.aa': 'taa', 'rnd.shadow': '1024', 'rnd.ground': 'cast', 'rnd.sharpen': 0,
      'rnd.scale': 1, 'rnd.detail': '100', 'rnd.texLimit': '0', 'rnd.bloom': true, 'rnd.particles': true, 'rnd.lights': true, 'rnd.selfShadow': true }));
  });

  it('undoes one row of the tier alone when another row of the tier has changed since, so that change stays', async () => {
    view('render');
    const bloom = await screen.findByRole('switch', { name: '泛光' });
    const save = vi.spyOn(getBridge().settings, 'save');
    fireEvent.click(bloom);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^已保存/), { action: expect.objectContaining({ label: '撤销' }) }));
    const undoBloom = (toast.mock.calls.at(-1)![1] as { action: { onClick: () => void } }).action.onClick;
    toast.mockClear();
    fireEvent.click(screen.getByRole('switch', { name: '角色粒子特效' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.particles': false }));
    await waitFor(() => expect(saved).toHaveBeenLastCalledWith('rnd.particles'));
    // One value changed: its row says so, no notice does.
    expect(toast).not.toHaveBeenCalled();
    undoBloom();
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ 'rnd.bloom': true }));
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
