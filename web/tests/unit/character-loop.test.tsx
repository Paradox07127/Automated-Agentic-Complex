// 播放方式 in the character page's bottom bar: 循环 plays the motion on the desktop until 停止, and loops the stage's live preview.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreviewPlacement } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { OperatorPage } from './operatorPage';
import { WithQuery } from './withQuery';

const RECT = { x: 40, y: 120, width: 300, height: 360, top: 120, left: 40, right: 340, bottom: 480, toJSON: () => ({}) } as DOMRect;
const EMPTY = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;

function install(over: Partial<Parameters<typeof createFakeBridge>[0]> = {}) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true, ...over });
  window.agenticComplex = bridge;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return 'previewStage' in this.dataset || 'previewLayer' in this.dataset ? RECT : EMPTY;
  });
  return {
    play: vi.spyOn(bridge.avatar, 'playAction').mockResolvedValue(),
    stop: vi.spyOn(bridge.avatar, 'stopAction').mockResolvedValue(),
    show: vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (_at: PreviewPlacement) => true),
  };
}

const mode = (name: string) => within(screen.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name }) as HTMLButtonElement;
const pickNod = () => act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('播放方式', () => {
  it('loops on the desktop until 停止, and loops the stage preview', async () => {
    const { play, stop, show } = install();
    render(<><div data-preview-layer="" /><OperatorPage /></>, { wrapper: WithQuery });
    await pickNod();
    await act(async () => void fireEvent.click(mode('循环')));
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'nod', loop: true })));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
    expect(play).toHaveBeenCalledWith('nod', 1, { loop: true });
    const stage = document.querySelector('[data-stage]') as HTMLElement;
    await act(() => vi.advanceTimersByTimeAsync(5000));
    vi.useRealTimers();
    expect(within(stage).getByRole('status').textContent).toContain('循环中 │ 点头附和');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(stop).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole('button', { name: /桌面预览/ })).toBeTruthy());
    expect(within(stage).queryByRole('status')).toBeNull();
  });

  it('says that the desktop keeps an edited motion as it was until she starts again, instead of playing that', async () => {
    const { play } = install();
    const toast = vi.fn();
    const { agentd, avatar } = window.agenticComplex!;
    const edited = { clips: [{ name: 'nod_a', uses: [{ type: 'action', key: 'nod' }] }], chains: { nod_a: [{ clip: 'nod_a' }] }, chain_edits: [{ op: 'set', clip: 'nod_a', next: null }] };
    const { request } = agentd;
    agentd.request = async <T,>(...[method, path, ...rest]: Parameters<typeof request>) => (path.endsWith('/motion-graph') ? { status: 200, body: edited as T } : request<T>(method, path, ...rest));
    vi.spyOn(avatar.motionChain, 'atStart').mockResolvedValue([]);
    render(<><div data-preview-layer="" /><OperatorPage toast={toast} /></>, { wrapper: WithQuery });
    await pickNod();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
    expect(play).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('要等角色下次启动'), { severity: 'warning' });
  });
});
