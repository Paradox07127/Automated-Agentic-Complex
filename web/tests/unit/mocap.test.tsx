import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MocapCaptureResult, ServiceRecord } from '../../src/bridge/protocol';
import { MocapTry } from '../../src/pages/mmd/MocapTry';
import { pluginsOn, pluginsReset } from './plugins';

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
  it('with 视频动捕 off, shows its controls disabled with where to turn it on, and 去开启 goes there', async () => {
    pluginsReset();
    const read = mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    const why = '已关闭：请在「功能」开启「视频动捕」';
    expect((await screen.findByRole('radiogroup', { name: '视频来源' })).getAttribute('aria-disabled')).toBe('true');
    expect(document.querySelector('[data-mocap="plugin-off"]')!.textContent).toContain(why);
    const start = screen.getByRole('button', { name: /开始实时跟跳/ });
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.getAttribute('title')).toBe(why);
    expect(screen.getByRole('switch', { name: '3D 手指' }).getAttribute('aria-disabled')).toBe('true');
    expect(read).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toContain('/features?item=plugins.motion_capture');
  });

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

  it('says a known capture failure in words and an unknown one without its code', async () => {
    mocapService('url');
    const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({ ok: false, reason: 'timeout' });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('clip.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('动捕服务响应超时');
    expect(alert.textContent).not.toContain('timeout');
    capture.mockResolvedValue({ ok: false, reason: 'HTTP 502' });
    await click(screen.getByRole('button', { name: /开始提取/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('动捕服务出错'));
    expect(screen.getByRole('alert').textContent).not.toContain('HTTP');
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

  it('when mocap service is off, directs user to the svc_mocap row on 功能', async () => {
    mocapService('off');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await click(await screen.findByRole('button', { name: /前往连接/ }));
    expect(window.location.hash).toContain('/features?item=svc_mocap');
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
    expect(result.textContent).toContain('2.0 秒');
    expect(result.textContent).toContain('instant');
    expect(result.textContent).not.toContain('面部');
    expect(result.textContent).toContain('3.4°');

    await click(within(result).getByRole('button', { name: '播放' }));
    await waitFor(() => expect(play).toHaveBeenCalledWith('mc-0123456789abcdef'));
    expect(toast).not.toHaveBeenCalled();
  });

  it('says 播放 cannot play while the stage preview is not shown', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue(CLIP);
    vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(false);
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('dance.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));
    const result = await screen.findByRole('group', { name: '提取的动作' });
    await click(within(result).getByRole('button', { name: '播放' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('舞台预览未显示，无法播放', { severity: 'warning' }));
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

  it('keeps 表情与眼神 for 实时跟跳, whose poses carry the face', async () => {
    mocapService('url');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('radiogroup', { name: '视频来源' });
    expect(screen.getByRole('switch', { name: '表情与眼神' })).toBeTruthy();
  });

  it('shows failure message when mocap capture fails', async () => {
    mocapService('url');
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({ ok: false, reason: 'offline' });

    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await pickVideo('clip.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('后台服务未连通');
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
      streamId: 'live-1', preview: 'AAAA', dt: .04,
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

  it('turns 开始实时跟跳 off with the reason when the renderer takes no live poses, and keeps it on while that is not known', async () => {
    mocapService('url');
    liveStubs();
    const details = await bridge.avatar.details();
    vi.spyOn(bridge.avatar, 'details').mockResolvedValue({ ...details, livePose: false });
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    const start = screen.getByRole('button', { name: /开始实时跟跳/ });
    await waitFor(() => expect(start.getAttribute('aria-disabled')).toBe('true'));
    expect(start.getAttribute('title')).toBe('当前渲染器不支持实时跟跳');
    await click(start);
    expect(bridge.mocap.startLive).not.toHaveBeenCalled();
    view.unmount();

    vi.spyOn(bridge.avatar, 'details').mockResolvedValue({ ...details, livePose: null });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(bridge.mocap.startLive).toHaveBeenCalledTimes(1);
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
