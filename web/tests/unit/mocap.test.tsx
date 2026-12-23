import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MocapCaptureResult } from '../../src/bridge/protocol';
import { MOCAP_SERVICE, type WireComponents } from '../../src/bridge/components';
import { MocapTry } from '../../src/pages/mmd/MocapTry';
import { pluginsOn, pluginsReset } from './plugins';
import { isDisabled } from './dom';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

let bridge: AgenticComplexBridge;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' });
const mocapService = (mode: ServiceRecord['mode']) =>
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('off'), mocap: record(mode), llm: record('off') });

beforeEach(() => {
  pluginsOn('motion_capture');
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});

afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  toast.mockReset();
});

const CLIP: Extract<MocapCaptureResult, { ok: true }> = {
  ok: true,
  id: 'mc-0123456789abcdef',
  seconds: 2.0,
  frames: 60,
  engine: 'instant',
  hasHands: true,
  hasFace: false,
  faceFrames: 0,
  quality: { self_collision_frames: 0, finger_lateral_max_deg: 3.4 },
  timingMs: { total_ms: 420 },
};

/** 本地视频, then 选择视频… picking `name`. */
async function pickVideo(name: string) {
  const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
  if (within(srcGroup).getByRole('radio', { name: '本地视频' }).getAttribute('aria-checked') !== 'true') await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
  vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: `h-${name}`, displayName: name });
  await click(await screen.findByRole('button', { name: '选择视频…' }));
  await screen.findByText(name);
}

describe('视频动捕', () => {
  it('says the service state could not be read, with 重试, instead of showing the controls as connected', async () => {
    mocapService('url').mockRejectedValueOnce({ code: 'failed' });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('读取视频动捕服务状态失败');
    expect(screen.queryByRole('radiogroup', { name: '视频来源' })).toBeNull();
    await click(within(alert).getByRole('button', { name: /重试/ }));
    expect(await screen.findByRole('radiogroup', { name: '视频来源' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends 应用内置 to the settings while its component is not installed', async () => {
    mocapService('app');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    expect(await screen.findByRole('button', { name: /前往连接/ })).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '视频来源' })).toBeNull();
  });

  it('does not send 应用内置 to an install when no built-in version is published for this computer', async () => {
    mocapService('app');
    const real = bridge.agentd.request.bind(bridge.agentd);
    // agentd's index answered 404, or it was read and lists no mocap service for this computer.
    for (const index of [{ state: 'failed', reason: 'unpublished' }, { state: 'ready', reason: null }]) {
      vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
        const r = await real(method, path, body);
        if (path !== '/components') return r;
        const b = r.body as WireComponents;
        return { ...r, body: { ...b, index: { ...b.index, ...index }, available: b.available.filter((e) => e.id !== MOCAP_SERVICE) } } as never;
      });
      render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
      await screen.findByRole('button', { name: /前往连接/ });
      const box = document.querySelector('[data-mocap="off"]')!.textContent ?? '';
      expect(box, index.state).not.toContain('安装');
      expect(box, index.state).toContain('「地址」「SSH」或「本机命令」');
      cleanup();
    }
  });

  it('says why only 前往连接 is shown when no mocap service is connected', async () => {
    mocapService('off');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: /前往连接/ });
    expect(document.querySelector('[data-mocap="off"]')!.textContent).toContain('尚未连接视频动捕服务');
  });

  it('says a set-up service it cannot reach on entering, with 前往连接, and greys 开始提取 with the reason before a video is run', async () => {
    mocapService('url');
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      path === '/mocap/health' ? ({ status: 200, body: { ok: false, configured: true, reason: 'unreachable' } } as never) : real(method, path, body),
    );
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await waitFor(() => expect(document.querySelector('[data-mocap="unreachable"]')).not.toBeNull());
    const box = document.querySelector<HTMLElement>('[data-mocap="unreachable"]')!;
    expect(box.textContent).toContain('无法连通动捕服务');
    expect(box.textContent).not.toContain('unreachable');
    expect(within(box).getByRole('button', { name: /前往连接/ })).toBeTruthy();
    await pickVideo('dance.mp4');
    const start = screen.getByRole('button', { name: /开始提取/ });
    expect(isDisabled(start)).toBe(true);
    expect(document.getElementById(start.getAttribute('aria-describedby') ?? '')?.textContent ?? '').toContain('无法连通动捕服务');
  });

  it('points a refused screen capture to the system settings instead of showing the browser’s error', async () => {
    mocapService('url');
    const { start } = liveStubs();
    start.mockResolvedValueOnce({ ok: false, streamId: 'demo', reason: 'permission_denied' });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('系统设置');
    expect(alert.textContent).toContain('屏幕录制');
    expect(alert.textContent).not.toContain('NotAllowedError');
    expect(alert.textContent).not.toContain('Permission denied');
  });

  it('picks a video, runs mocap.captureVideo without the face the preview cannot play, displays quality summary, and plays the clip', async () => {
    mocapService('url');
    const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(CLIP);
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(true);

    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('dance.mp4');
    expect(bridge.files.pickFile).toHaveBeenCalledWith({ purpose: 'mocap_video' });
    expect(screen.queryByRole('switch', { name: '表情与眼神' })).toBeNull();

    const group = screen.getByRole('radiogroup', { name: '识别方式' });
    await click(within(group).getByRole('radio', { name: '本机极速' }));
    await click(screen.getByRole('button', { name: /开始提取/ }));

    expect(capture).toHaveBeenCalledWith({
      handle: 'h-dance.mp4',
      engine: 'instant',
      includeHands: true,
      includeFace: false,
      animeStyle: true,
      maxSeconds: 15,
    });
    const result = await screen.findByRole('group', { name: '提取的动作' });
    expect(result.textContent).toContain('2.0 秒 │ 本机极速');
    expect(result.textContent).not.toContain('instant');
    expect(result.textContent).not.toContain('面部');
    expect(result.textContent).toContain('3.4°');

    await click(within(result).getByRole('button', { name: '播放' }));
    await waitFor(() => expect(play).toHaveBeenCalledWith('mc-0123456789abcdef'));
    expect(toast).not.toHaveBeenCalled();
  });

  it('drops the result once another video, engine or option is picked: it belongs to what it was made from', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(CLIP);
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('a.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));
    await screen.findByRole('group', { name: '提取的动作' });
    await pickVideo('b.mp4');
    expect(screen.queryByRole('group', { name: '提取的动作' })).toBeNull();
    expect(screen.getByRole('button', { name: /开始提取/ })).toBeTruthy();
    await click(screen.getByRole('button', { name: /开始提取/ }));
    await screen.findByRole('group', { name: '提取的动作' });
    await click(within(screen.getByRole('radiogroup', { name: '识别方式' })).getByRole('radio', { name: '高精度 GPU' }));
    expect(screen.queryByRole('group', { name: '提取的动作' })).toBeNull();
  });

  it('does not take a picked file of a format the service refuses, and says which formats it takes', async () => {
    mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-notes', displayName: 'notes.txt' });
    await click(screen.getByRole('button', { name: '选择视频…' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('选择视频文件失败：不支持该视频格式，请使用 MP4、MOV、WebM、MKV 或 AVI', { severity: 'danger' }));
    expect(screen.queryByText('notes.txt')).toBeNull();
    expect(screen.getByText('未选择视频')).toBeTruthy();
    expect(isDisabled(screen.getByRole('button', { name: /开始提取/ }))).toBe(true);
  });

  it.each([
    [0, '选择视频文件失败：文件是空的（0 字节），请换一个能正常播放的视频'],
    [300 * 1024 * 1024, '选择视频文件失败：文件超过 256 MB 的上限，请先剪短或压缩后再选择'],
  ])('does not take a picked video of %i bytes, which the service refuses, and says why at once', async (size, message) => {
    mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-odd', displayName: 'odd.mp4', size });
    await click(screen.getByRole('button', { name: '选择视频…' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(message, { severity: 'danger' }));
    expect(screen.queryByText('odd.mp4')).toBeNull();
    expect(screen.getByText('未选择视频')).toBeTruthy();
    expect(isDisabled(screen.getByRole('button', { name: /开始提取/ }))).toBe(true);
  });

  it('takes a picked video whose size the shell could not read', async () => {
    mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-unread', displayName: 'unread.mp4', size: null });
    await click(screen.getByRole('button', { name: '选择视频…' }));
    await screen.findByText('unread.mp4');
    expect(isDisabled(screen.getByRole('button', { name: /开始提取/ }))).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it('greys 播放 and 再提取 of a made clip once the plug-in is turned off', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(CLIP);
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('a.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));
    await screen.findByRole('group', { name: '提取的动作' });
    await act(async () => pluginsReset());
    const result = screen.getByRole('group', { name: '提取的动作' });
    expect(within(result).getByRole('button', { name: '播放' }).getAttribute('aria-disabled')).toBe('true');
    expect(within(result).getByRole('button', { name: '再提取' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('says a failure it has no words for as of unknown cause, not as a capture the screen refused', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'listSources').mockRejectedValue(new Error('boom'));
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('原因未知');
    expect(alert.textContent).not.toContain('屏幕或窗口');
  });

  it('holds the sources while a follow starts, so the one it follows stays the one marked', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([
      { id: 'window:1:0', name: 'A', kind: 'window', thumbnailDataUrl: '' },
      { id: 'window:2:0', name: 'B', kind: 'window', thumbnailDataUrl: '' },
    ]);
    const opening = deferred<{ ok: boolean; streamId: string }>();
    const start = vi.spyOn(bridge.mocap, 'startLive').mockReturnValueOnce(opening.promise);
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'B' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'window:1:0' }));
    expect(screen.getByRole('button', { name: 'B' }).getAttribute('aria-disabled')).toBe('true');
    await click(screen.getByRole('button', { name: 'B' }));
    expect(screen.getByRole('option', { name: 'A' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('button', { name: '刷新画面' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('offers only 实时跟跳 and 本地视频 as video sources', async () => {
    mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    expect(within(srcGroup).getAllByRole('radio').map((r) => r.textContent)).toEqual(['实时跟跳', '本地视频']);
  });

  it('defaults to 实时跟跳, lists sources, streams frames via pushFrame, and calls stopLive', async () => {
    mocapService('url');
    const listSources = vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([
      { id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' },
    ]);
    const pushFrame = vi.spyOn(bridge.mocap, 'pushFrame').mockResolvedValue({
      ok: true,
      streamId: 'live-1', preview: 'AAAA', dt: .04, latencyMs: 42,
      detected: true,
      detectedFace: true,
      hasHands: true,
      hasFace: true,
      faceControls: 20,
      delivered: true,
      timingMs: { analyze: 34, retarget: 2.2, total: 36.5 },
    });
    const stopLive = vi.spyOn(bridge.mocap, 'stopLive').mockResolvedValue({ ok: true, streamId: 'live-1' });
    const start = vi.spyOn(bridge.mocap, 'startLive');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    expect(listSources).toHaveBeenCalled();

    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(start).toHaveBeenCalledWith(expect.objectContaining({sourceId: 'window:77:0'}));
    await waitFor(() => expect(pushFrame).toHaveBeenCalled());
    expect(pushFrame.mock.calls[0]?.[0]).toMatchObject({
      streamId: start.mock.calls[0]![0].streamId,
      includeHands: true,
      includeFace: true,
      animeStyle: true,
    });
    const status = await screen.findByRole('status', { name: '实时动捕状态' });
    expect(status.textContent).toContain('人体已锁定');
    expect(status.textContent).toContain('桌面同步中');

    await click(screen.getByRole('button', { name: /停止跟跳/ }));
    await waitFor(() => expect(stopLive).toHaveBeenCalled());
    expect(stopLive).toHaveBeenCalledWith({ streamId: start.mock.calls[0]![0].streamId });
  });

  it('keeps the last frame rate when a frame comes with no time since the one before', async () => {
    mocapService('url');
    const { pushFrame } = liveStubs();
    const frame = (dt: number) => ({ ok: true as const, streamId: 'live-1', preview: '', dt, latencyMs: 42, detected: true, detectedFace: false, hasHands: false, hasFace: false, faceControls: 0, delivered: true, timingMs: { analyze: 34, retarget: 2.2, total: 36.5 } });
    pushFrame.mockResolvedValueOnce(frame(.04)).mockResolvedValueOnce(frame(0)).mockReturnValue(new Promise(() => {}));
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(3));
    const status = await screen.findByRole('status', { name: '实时动捕状态' });
    expect(status.textContent).toContain('25.0');
    expect(status.textContent).not.toContain('Infinity');
  });

  it('keeps a single request in flight and ignores a late result after hiding', async () => {
    mocapService('url');
    const { pushFrame, stopLive } = liveStubs();
    const pending = deferred<Awaited<ReturnType<typeof bridge.mocap.pushFrame>>>();
    pushFrame.mockReturnValueOnce(pending.promise);
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(1));
    const streamId = pushFrame.mock.calls[0]![0].streamId;
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden />);
    expect(stopLive).toHaveBeenCalledWith({ streamId });
    await act(async () => pending.resolve({ ok: false, reason: 'timeout', streamId }));
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status', { name: '实时动捕状态' })).toBeNull();
    expect(pushFrame).toHaveBeenCalledTimes(1);
  });

  it('says the follow is getting ready until its first frame comes, and drops that once it fails', async () => {
    mocapService('url');
    const { pushFrame } = liveStubs();
    const first = deferred<Awaited<ReturnType<typeof bridge.mocap.pushFrame>>>();
    const again = deferred<Awaited<ReturnType<typeof bridge.mocap.pushFrame>>>();
    pushFrame.mockReturnValueOnce(first.promise).mockReturnValue(again.promise);
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    const ready = await screen.findByRole('status', { name: '正在准备实时跟跳' });
    expect(ready.textContent).toContain('第一次');
    expect(ready.textContent).toContain('停止跟跳');
    const streamId = pushFrame.mock.calls[0]![0].streamId;
    await act(async () => first.resolve({ ok: true, streamId, preview: '', dt: .04, latencyMs: 42, detected: true, detectedFace: false, hasHands: false, hasFace: false, faceControls: 0, delivered: true, timingMs: { analyze: 34, retarget: 2.2, total: 36.5 } }));
    await screen.findByRole('status', { name: '实时动捕状态' });
    expect(screen.queryByRole('status', { name: '正在准备实时跟跳' })).toBeNull();

    await click(screen.getByRole('button', { name: /停止跟跳/ }));
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await screen.findByRole('status', { name: '正在准备实时跟跳' });
    await act(async () => again.resolve({ ok: false, streamId: pushFrame.mock.calls.at(-1)![0].streamId, reason: 'timeout' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('status', { name: '正在准备实时跟跳' })).toBeNull();
  });

  it('draws the page again for a followed frame only when the readings it shows have changed', async () => {
    mocapService('url');
    const { pushFrame } = liveStubs();
    let n = 0;
    // The latency moves below the whole milliseconds the status shows.
    pushFrame.mockImplementation(async ({ streamId }) => ({ ok: true, streamId, preview: '', dt: 0.04, latencyMs: 42 + (n++ % 3) / 10, detected: true, detectedFace: true, hasHands: true, hasFace: true, faceControls: 20, delivered: true, timingMs: { analyze: 34, retarget: 2.2, total: 36.5 } }));
    let commits = 0;
    render(
      <Profiler id="mocap" onRender={() => void (commits += 1)}>
        <MocapTry character="voice_a" toast={toast} hidden={false} />
      </Profiler>,
    );
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect((await screen.findByRole('status', { name: '实时动捕状态' })).textContent).toContain('42');
    await waitFor(() => expect(pushFrame.mock.calls.length).toBeGreaterThanOrEqual(3));
    const from = commits;
    const calls = pushFrame.mock.calls.length;
    await waitFor(() => expect(pushFrame.mock.calls.length).toBeGreaterThanOrEqual(calls + 10));
    expect(commits - from).toBe(0);
  });

  it('ends the follow and its capture once the window is hidden, where no frame comes to pace it, and says why', async () => {
    mocapService('url');
    const { pushFrame, stopLive } = liveStubs();
    pushFrame.mockImplementation(async ({ streamId }) => ({ ok: true, streamId, preview: '', dt: 0.04, latencyMs: 42, detected: true, detectedFace: false, hasHands: false, hasFace: false, faceControls: 0, delivered: true, timingMs: { analyze: 34, retarget: 2.2, total: 36.5 } }));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await screen.findByRole('status', { name: '实时动捕状态' });
    const streamId = pushFrame.mock.calls[0]![0].streamId;
    visibility.mockReturnValue('hidden');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(stopLive).toHaveBeenCalledWith({ streamId });
    expect(within(screen.getByRole('alert')).getByText(/主窗口最小化或被遮住时无法跟跳/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /开始实时跟跳/ })).toBeTruthy();
  });

  it('lets go of the sources’ thumbnails while its tab is hidden, and reads them again when shown', async () => {
    mocapService('url');
    liveStubs();
    const listSources = vi.mocked(bridge.mocap.listSources);
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden />);
    expect(screen.queryByRole('button', { name: 'Bilibili Dance' })).toBeNull();
    const reads = listSources.mock.calls.length;
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    expect(listSources.mock.calls.length).toBe(reads + 1);
  });

  it('releases a source whose start is outstanding when the character changes', async () => {
    mocapService('url');
    const { start, pushFrame, stopLive } = liveStubs();
    const opening = deferred<{ok: boolean; streamId: string}>();
    start.mockReturnValueOnce(opening.promise);
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    const streamId = start.mock.calls[0]![0].streamId;
    view.rerender(<MocapTry character="si" toast={toast} hidden={false} />);
    await act(async () => opening.resolve({ ok: true, streamId }));
    expect(stopLive).toHaveBeenCalledWith({ streamId });
    expect(pushFrame).not.toHaveBeenCalled();
  });
});

function liveStubs() {
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' }]);
  return { start: vi.spyOn(bridge.mocap, 'startLive'), stopLive: vi.spyOn(bridge.mocap, 'stopLive'), pushFrame: vi.spyOn(bridge.mocap, 'pushFrame') };
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
