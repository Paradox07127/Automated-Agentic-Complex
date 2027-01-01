import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { PhotoRoot } from '../../src/surfaces/desktop/PhotoRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount(capture: boolean, folder = '/Users/demo/Pictures') {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(bridge.photo, 'onState').mockImplementation((cb) => {
    cb({ anchor: { x: 700, y: 300, width: 180, height: 280 }, capture, pose: null, poses: [{ id: 'pose', title: '拍照姿势' }], filter: '', folder });
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<PhotoRoot />);
  return { photo: bridge.photo, capture: vi.spyOn(bridge.photo, 'capture').mockResolvedValue({ file: 'a.png', width: 1620, height: 2880 }) };
}
const press = (name: string | RegExp) => act(async () => fireEvent.click(screen.getByRole('button', { name })));
const result = () => screen.getByRole('status').textContent;

it('takes a picture and offers 复制 and the file manager for it; each failure shows its reason', async () => {
  const { photo, capture } = mount(true);
  capture.mockRejectedValueOnce({ code: 'failed', detail: 'busy' });
  await press('拍照');
  expect(result()).toBe('拍摄失败：角色正在忙，稍后再拍');
  fireEvent.click(screen.getByRole('radio', { name: '1.5 倍' }));
  await press('拍照');
  expect(capture).toHaveBeenLastCalledWith(150);
  expect(result()).toContain('已保存1620 × 2880');
  await press('复制');
  expect(screen.getByText('已复制')).toBeTruthy();
  vi.spyOn(photo, 'reveal').mockRejectedValueOnce({ code: 'failed', detail: '文件已移动' });
  await press('在 Finder 中显示');
  expect(screen.getByRole('alert').textContent).toBe('无法打开文件位置：文件已移动');
  vi.spyOn(photo, 'close').mockRejectedValueOnce({ code: 'failed', detail: '窗口已失效' });
  await press(/关闭/);
  expect(screen.getByRole('alert').textContent).toBe('未能关闭拍照：窗口已失效。请再试一次');
  const pose = vi.spyOn(photo, 'pose');
  await press('拍照姿势');
  expect(pose).toHaveBeenCalledWith('pose');
});

it('takes nothing while her renderer cannot capture, and says so', async () => {
  const { capture } = mount(false);
  await press('拍照');
  expect(result()).toBe('当前画面暂不支持截图');
  expect(capture).not.toHaveBeenCalled();
});

it.each([['/Users/demo/Pictures', 'Pictures'], ['D:\\', 'D:\\'], ['/', '/']])('names the folder %s', (folder, name) => {
  mount(true, folder);
  expect(screen.getByText(name)).toBeTruthy();
});
