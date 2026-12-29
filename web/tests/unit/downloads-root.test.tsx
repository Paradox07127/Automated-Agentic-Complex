import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DownloadItem } from '../../src/bridge/overlays';
import { DownloadsRoot } from '../../src/surfaces/desktop/DownloadsRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
const MB = 1024 ** 2;
const ITEM: DownloadItem = { id: 'service.mocap', of: 'component', state: 'downloading', fraction: 0, bytes: 200 * MB, version: null, reason: null, why: null };
let push: (...items: Partial<DownloadItem>[]) => Promise<void>;
let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  vi.useFakeTimers();
  bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let onList = (_: DownloadItem[]) => {};
  vi.spyOn(bridge.downloads, 'onList').mockImplementation((cb) => ((onList = cb), () => {}));
  push = (...items) => act(async () => onList(items.map((i) => ({ ...ITEM, ...i }))));
  render(<DownloadsRoot />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));

it('shows how far a download is and how fast, and cancels it', async () => {
  const cancel = vi.spyOn(bridge.downloads, 'cancel').mockResolvedValue();
  await push({});
  await act(async () => vi.advanceTimersByTime(2000));
  await push({ fraction: 0.1 });
  await act(async () => vi.advanceTimersByTime(2000));
  screen.getByText('动捕组件');
  screen.getByText('10%');
  screen.getByText('5.0 MB/s │ 20 MB / 200 MB');
  // A report counts at once.
  await push({ fraction: 0.2 });
  screen.getByText('10.0 MB/s │ 40 MB / 200 MB');
  // Another attempt starts over, from what is on disk already.
  await push({ state: 'verifying' });
  await push({ fraction: 0.5 });
  await act(async () => vi.advanceTimersByTime(2000));
  screen.getByText('100 MB / 200 MB');
  await push({ fraction: 0.6 });
  screen.getByText('10.0 MB/s │ 120 MB / 200 MB');
  await push({ fraction: 0.1 });
  screen.getByText('20 MB / 200 MB');
  await push({ fraction: 0.2 });
  screen.getByText('40 MB / 200 MB');
  await push({ fraction: 0 });
  screen.getByText(/0 MB \/ 200 MB$/);
  await press('取消下载 动捕组件');
  expect(cancel).toHaveBeenCalledWith('service.mocap');
});

it('offers what each end leaves to do: the restart, the page that downloads again', async () => {
  const action = vi.spyOn(bridge.app, 'action').mockResolvedValue(undefined as never), open = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  await push({ id: 'app-update', of: 'app', state: 'downloading', bytes: null, version: '2.0' });
  expect(screen.queryByRole('button', { name: /取消/ })).toBeNull();
  await push({ id: 'app-update', of: 'app', state: 'ready', version: '2.0' }, { id: 'voice.breeze', of: 'voice', state: 'failed', reason: 'disk_space', why: 'job' });
  await press('立即重启更新');
  expect(action).toHaveBeenCalledWith('install_update');
  screen.getByText('未完成：磁盘空间不足');
  await press('查看');
  expect(open.mock.calls[0]![0]).toContain('/features?item=tts');
  await push({ id: 'voice.breeze-engine', state: 'failed', reason: 'disk_space', why: 'job' });
  screen.getByText('Breeze 引擎');
  await press('查看');
  expect(open.mock.calls[1]![0]).toContain('/features?item=tts');
  await push({ id: 'harness.pi', state: 'failed', reason: 'disk_space', why: 'job' });
  await press('查看');
  expect(open.mock.calls[2]![0]).toContain('/settings?group=about&item=comp_harness.pi');
});
