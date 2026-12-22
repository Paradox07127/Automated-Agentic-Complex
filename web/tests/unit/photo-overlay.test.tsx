// `stack.html#/photo`: 拍照 in a small bar under her — the shutter, the result (已保存 · 拷贝 · the file manager), 关闭.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { PhotoOverlayState } from '../../src/bridge/photo';
import { PhotoRoot } from '../../src/surfaces/desktop/PhotoRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const ANCHOR = { x: 700, y: 300, width: 180, height: 280 };

function mount(flags: { capture: boolean }) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: PhotoOverlayState) => void = () => {};
  vi.spyOn(bridge.photo, 'onState').mockImplementation((cb) => {
    push = cb;
    cb({ anchor: ANCHOR, ...flags });
    return () => {};
  });
  const calls = {
    capture: vi.spyOn(bridge.photo, 'capture').mockResolvedValue({ file: 'Agentic Complex-voice_a-20261116-120000.png' }),
    copy: vi.spyOn(bridge.photo, 'copy'),
    reveal: vi.spyOn(bridge.photo, 'reveal'),
    close: vi.spyOn(bridge.photo, 'close'),
    regions: vi.spyOn(bridge.window, 'setInteractiveRegions'),
  };
  window.agenticComplex = bridge;
  render(<PhotoRoot />);
  return { calls, show: (s: PhotoOverlayState) => act(() => push(s)) };
}

describe('PhotoRoot', () => {
  it('takes a transparent capture with the shutter, says 已保存 and offers 复制 and the file manager for it', async () => {
    const v = mount({ capture: true });
    const shutter = screen.getByRole('button', { name: '拍照' });
    expect(shutter.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(shutter);
    expect(v.calls.capture).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('已保存')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(await screen.findByText('已复制')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '在 Finder 中显示' }));
    expect([v.calls.copy.mock.calls, v.calls.reveal.mock.calls]).toEqual([[[]], [[]]]);
    expect(screen.getByText('已保存').getAttribute('title')).toBe('Agentic Complex-voice_a-20261116-120000.png');
  });

  it('greys the shutter without capture and says why', () => {
    const v = mount({ capture: false });
    const shutter = screen.getByRole('button', { name: '拍照' });
    expect(shutter.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('当前画面暂不支持截图')).toBeTruthy();
    fireEvent.click(shutter);
    expect(v.calls.capture).not.toHaveBeenCalled();
  });

  it('surfaces copy and reveal failures inline instead of swallowing them', async () => {
    const v = mount({ capture: true });
    v.calls.copy.mockRejectedValueOnce({ code: 'failed', detail: '剪贴板不可用' });
    v.calls.reveal.mockRejectedValueOnce({ code: 'failed', detail: '文件已移动' });
    fireEvent.click(screen.getByRole('button', { name: '拍照' }));
    await screen.findByText('已保存');
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect((await screen.findByRole('alert')).textContent).toBe('复制失败：剪贴板不可用');
    fireEvent.click(screen.getByRole('button', { name: '在 Finder 中显示' }));
    expect((await screen.findByRole('alert')).textContent).toBe('无法打开文件位置：文件已移动');
  });

  it('says why a capture failed: busy, no answer in time, unsupported, or the shell’s own reason', async () => {
    const v = mount({ capture: true });
    const cases: Array<[unknown, string]> = [
      [{ code: 'failed', detail: 'busy' }, '拍摄失败：角色正在忙，稍后再拍'],
      [{ code: 'failed', detail: 'timeout' }, '拍摄失败：角色画面无响应，请稍后再拍；仍不行请在「诊断」里重启角色画面'],
      [{ code: 'failed', detail: 'unsupported' }, '拍摄失败：当前版本暂不支持'],
      [{ code: 'failed', detail: '拍照条已关闭' }, '拍摄失败：拍照条已关闭'],
    ];
    for (const [failure, says] of cases) {
      v.calls.capture.mockRejectedValueOnce(failure);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: '拍照' })));
      expect(screen.getByRole('status').textContent).toBe(says);
    }
  });

  it('says so in the result when 关闭 does not close the bar', async () => {
    const v = mount({ capture: true });
    v.calls.close.mockRejectedValueOnce({ code: 'failed', detail: '窗口已失效' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /关闭/ })));
    expect(screen.getByRole('status').textContent).toBe('未能关闭拍照条：窗口已失效。请再试一次');
  });
});
