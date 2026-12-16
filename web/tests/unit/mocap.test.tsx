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
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), motion: record('off'), mocap: record(mode), llm: record('off') });

/** Sets the video's frame callback; jsdom's video has none. */
const frameCallback = (fn: (cb: VideoFrameRequestCallback) => number) =>
  Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { configurable: true, writable: true, value: fn });

beforeEach(() => {
  pluginsOn('motion_capture');
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  frameCallback((cb) => window.setTimeout(() => cb(performance.now(), {} as VideoFrameCallbackMetadata), 8));
});

afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  toast.mockReset();
  Reflect.deleteProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback');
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
    const why = '已关闭：请在设置中开启「视频动捕」';
    expect((await screen.findByRole('radiogroup', { name: '视频来源' })).getAttribute('aria-disabled')).toBe('true');
    expect(document.querySelector('[data-mocap="plugin-off"]')!.textContent).toContain(why);
    const start = screen.getByRole('button', { name: /开始实时跟跳/ });
    expect(start.getAttribute('aria-disabled')).toBe('true');
    expect(start.getAttribute('title')).toBe(why);
    expect(screen.getByRole('switch', { name: '3D 手指' }).getAttribute('aria-disabled')).toBe('true');
    expect(read).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: /去开启/ }));
    expect(window.location.hash).toContain('/settings?group=perm&item=plugins.motion_capture');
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
    const { getUserMedia } = liveStubs();
    getUserMedia.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('系统设置');
    expect(alert.textContent).toContain('屏幕录制');
    expect(alert.textContent).not.toContain('NotAllowedError');
    expect(alert.textContent).not.toContain('Permission denied');
  });

  it('when mocap service is off, directs user to svc_mocap settings', async () => {
    mocapService('off');
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await click(await screen.findByRole('button', { name: /去连接/ }));
    expect(window.location.hash).toContain('/settings?group=perm&item=svc_mocap');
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
      streamId: 'live-1',
      detected: true,
      detectedFace: true,
      hasHands: true,
      hasFace: true,
      faceControls: 20,
      delivered: true,
      timingMs: { analyze: 34, retarget: 2.2, total: 36.5 },
    });
    const stopLive = vi.spyOn(bridge.mocap, 'stopLive').mockResolvedValue({ ok: true, streamId: 'live-1' });
    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop }],
      getVideoTracks: () => [{ stop: trackStop, addEventListener: vi.fn() }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(fakeStream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['AAAA'], { type: 'image/jpeg' })));

    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    expect(listSources).toHaveBeenCalled();

    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await waitFor(() => expect(pushFrame).toHaveBeenCalled());
    expect(pushFrame.mock.calls[0]?.[0]).toMatchObject({
      imageBase64: 'QUFBQQ==',
      includeHands: true,
      includeFace: true,
      animeStyle: true,
    });
    const status = await screen.findByRole('status', { name: '实时动捕状态' });
    expect(status.textContent).toContain('人体已锁定');
    expect(status.textContent).toContain('桌面同步中');

    await click(screen.getByRole('button', { name: /停止跟跳/ }));
    await waitFor(() => expect(stopLive).toHaveBeenCalled());
    expect(trackStop).toHaveBeenCalled();
  });

  it('turns 开始实时跟跳 off with the reason when the renderer takes no live poses, and keeps it on while that is not known', async () => {
    mocapService('url');
    const { getUserMedia } = liveStubs();
    const details = await bridge.avatar.details();
    vi.spyOn(bridge.avatar, 'details').mockResolvedValue({ ...details, livePose: false });
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    const start = screen.getByRole('button', { name: /开始实时跟跳/ });
    await waitFor(() => expect(start.getAttribute('aria-disabled')).toBe('true'));
    expect(start.getAttribute('title')).toBe('当前渲染器不支持实时跟跳');
    await click(start);
    expect(getUserMedia).not.toHaveBeenCalled();
    view.unmount();

    vi.spyOn(bridge.avatar, 'details').mockResolvedValue({ ...details, livePose: null });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('keeps 开始实时跟跳 off while the capture is asked for, and stops a stream that comes back after the follow ended', async () => {
    mocapService('url');
    const { streams, getUserMedia } = liveStubs();
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    const start = screen.getByRole('button', { name: /开始实时跟跳/ });
    await click(start);
    await click(start);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(start.getAttribute('aria-busy')).toBe('true');
    view.rerender(<MocapTry character="si" toast={toast} hidden={false} />);
    await act(async () => streams[0]!.resolve());
    expect(streams[0]!.stop).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /停止跟跳/ })).toBeNull();
    expect(screen.getByRole('button', { name: /开始实时跟跳/ }).getAttribute('aria-busy')).toBeNull();
  });

  it('tells the shell of a follow before it asks for the capture, and ends it there when the start is cancelled or fails', async () => {
    mocapService('url');
    const { getUserMedia } = liveStubs();
    const startLive = vi.spyOn(bridge.mocap, 'startLive');
    const stopLive = vi.mocked(bridge.mocap.stopLive);
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(startLive).toHaveBeenCalledTimes(1);
    expect(startLive.mock.invocationCallOrder[0]).toBeLessThan(getUserMedia.mock.invocationCallOrder[0]!);
    const first = startLive.mock.calls[0]![0].streamId;
    view.rerender(<MocapTry character="si" toast={toast} hidden={false} />);
    expect(stopLive).toHaveBeenCalledWith({ streamId: first });

    getUserMedia.mockRejectedValueOnce(new Error('NotAllowedError'));
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    expect(startLive).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(stopLive).toHaveBeenCalledWith({ streamId: startLive.mock.calls[1]![0].streamId }));
  });

  it('a pump of a stopped follow sends nothing more after 停止 then 开始', async () => {
    mocapService('url');
    const { streams, frames, pushes, pushFrame } = liveStubs();
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[0]!.resolve());
    await act(async () => frames.splice(0).forEach((f) => f()));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(1));
    await click(screen.getByRole('button', { name: /停止跟跳/ }));
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[1]!.resolve());
    await act(async () => frames.splice(0).forEach((f) => f()));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(2));
    expect(pushFrame.mock.calls[1]![0].streamId).not.toBe(pushFrame.mock.calls[0]![0].streamId);
    // The stopped follow's answer comes back while the new one waits for its own.
    await act(async () => pushes[0]!());
    await act(async () => new Promise((r) => setTimeout(r, 40)));
    await act(async () => frames.splice(0).forEach((f) => f()));
    expect(pushFrame).toHaveBeenCalledTimes(2);
  });

  it('takes the newest browser frame immediately after a slow pose and discards the intervening frames', async () => {
    mocapService('url');
    const { streams, frames, pushes, pushFrame } = liveStubs();
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[0]!.resolve());
    const tick = async () => act(async () => frames.splice(0).forEach((f) => f()));
    clock.t = 100;
    await tick();
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(1));
    for (const at of [140, 180, 220]) {
      clock.t = at;
      await tick();
    }
    expect(pushFrame).toHaveBeenCalledTimes(1);
    await act(async () => pushes[0]!());
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(2));
    expect(pushFrame.mock.calls[1]![0].dt).toBeCloseTo(.12);
    await act(async () => pushes[1]!());
    expect(pushFrame).toHaveBeenCalledTimes(2);
  });

  it('sends a frame only once the video has a new one, and counts FPS from one send to the next', async () => {
    mocapService('url');
    clock.t = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
    const { streams, frames, pushFrame } = liveStubs({ encodeMs: 40, rpcMs: 10 });
    render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[0]!.resolve());
    await act(async () => frames.splice(0).forEach((f) => f()));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(1));
    await act(async () => new Promise((r) => setTimeout(r, 40)));
    expect(pushFrame).toHaveBeenCalledTimes(1);
    await act(async () => frames.splice(0).forEach((f) => f()));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(2));
    const status = await screen.findByRole('status', { name: '实时动捕状态' });
    // Encoding takes 40 ms and the answer 10 ms: sends are 50 ms apart.
    await waitFor(() => expect(status.textContent).toContain('20.0 FPS'));
  });

  it('keeps the capture surface across equal frames and resizes when the video changes', async () => {
    mocapService('url');
    const { streams, frames, pushFrame } = liveStubs({ rpcMs: 1 });
    const writeWidth = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
    const writeHeight = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[0]!.resolve());
    const video = view.container.querySelector('video')!;
    const frame = async (width: number, height: number) => {
      Object.defineProperty(video, 'videoWidth', { value: width, configurable: true });
      Object.defineProperty(video, 'videoHeight', { value: height, configurable: true });
      const next = pushFrame.mock.calls.length + 1;
      await act(async () => frames.splice(0).forEach((f) => f()));
      await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(next));
    };
    await frame(480, 270);
    writeWidth.mockClear();
    writeHeight.mockClear();
    await frame(480, 270);
    expect(writeWidth).not.toHaveBeenCalled();
    expect(writeHeight).not.toHaveBeenCalled();
    await frame(1024, 768);
    expect(writeWidth).toHaveBeenLastCalledWith(512);
    expect(writeHeight).toHaveBeenLastCalledWith(384);
    expect(pushFrame).toHaveBeenCalledTimes(3);
  });

  it('shows no stats row once the follow stopped by hiding the tab', async () => {
    mocapService('url');
    const { streams, frames, pushFrame } = liveStubs({ rpcMs: 1 });
    const view = render(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: 'Bilibili Dance' });
    await click(screen.getByRole('button', { name: /开始实时跟跳/ }));
    await act(async () => streams[0]!.resolve());
    await act(async () => frames.splice(0).forEach((f) => f()));
    await waitFor(() => expect(pushFrame).toHaveBeenCalledTimes(1));
    await screen.findByRole('status', { name: '实时动捕状态' });
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden />);
    view.rerender(<MocapTry character="voice_a" toast={toast} hidden={false} />);
    await screen.findByRole('button', { name: /开始实时跟跳/ });
    expect(screen.queryByRole('status', { name: '实时动捕状态' })).toBeNull();
  });
});

/** The time performance.now answers where a test stubs it; the stubs below move it on either way. */
const clock = { t: 0 };

/** getUserMedia holding one stream per call, a pushFrame that answers after `rpcMs` (or waits in `pushes` without it), and the
 *  video's frame callbacks held in `frames` until run. */
function liveStubs(opts: { encodeMs?: number; rpcMs?: number } = {}) {
  vi.spyOn(bridge.mocap, 'listSources').mockResolvedValue([{ id: 'window:77:0', name: 'Bilibili Dance', kind: 'window', thumbnailDataUrl: '' }]);
  const ok = { ok: true as const, streamId: 'x', detected: true, detectedFace: true, hasHands: true, hasFace: true, faceControls: 20, delivered: true, timingMs: { analyze: 4, retarget: 1, total: 5 } };
  const pushes: Array<() => void> = [];
  const pushFrame = vi.spyOn(bridge.mocap, 'pushFrame').mockImplementation(async () => {
    if (opts.rpcMs === undefined) await new Promise<void>((r) => pushes.push(r));
    else clock.t += opts.rpcMs;
    return ok;
  });
  vi.spyOn(bridge.mocap, 'stopLive').mockResolvedValue({ ok: true, streamId: 'x' });
  const streams: Array<{ resolve: () => void; stop: ReturnType<typeof vi.fn> }> = [];
  const getUserMedia = vi.fn(
    () =>
      new Promise<MediaStream>((resolve) => {
        const stop = vi.fn();
        const stream = { getTracks: () => [{ stop }], getVideoTracks: () => [{ stop, addEventListener: vi.fn() }] } as unknown as MediaStream;
        streams.push({ resolve: () => resolve(stream), stop });
      }),
  );
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => {
    clock.t += opts.encodeMs ?? 0;
    done(new Blob(['AAAA'], { type: 'image/jpeg' }));
  });
  const frames: Array<() => void> = [];
  frameCallback((cb) => frames.push(() => cb(clock.t, {} as VideoFrameCallbackMetadata)));
  return { streams, frames, pushes, pushFrame, getUserMedia };
}
