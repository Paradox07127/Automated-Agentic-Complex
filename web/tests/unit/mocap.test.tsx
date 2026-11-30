import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import { MocapTry } from '../../src/pages/character/MocapTry';
import { pluginsOn, pluginsReset } from './plugins';

let bridge: AgenticComplexBridge;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' });
const mocapService = (mode: ServiceRecord['mode']) =>
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), motion: record('off'), mocap: record(mode), llm: record('off') });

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

describe('视频动捕', () => {
  it('with 视频动捕 off, directs user to plugin toggle instead of showing capture controls', async () => {
    pluginsReset();
    mocapService('url');
    render(<MocapTry character="pelica" toast={toast} />);
    await click(await screen.findByRole('button', { name: /去开启/ }));
    expect(window.location.hash).toContain('/settings?group=perm&item=plugins.motion_capture');
    expect(screen.queryByRole('button', { name: '选择视频' })).toBeNull();
  });

  it('when mocap service is off, directs user to svc_mocap settings', async () => {
    mocapService('off');
    render(<MocapTry character="pelica" toast={toast} />);
    await click(await screen.findByRole('button', { name: /去连接/ }));
    expect(window.location.hash).toContain('/settings?group=services&item=svc_mocap');
  });

  it('picks a video, runs mocap.captureVideo, displays quality summary, and plays the clip', async () => {
    mocapService('url');
    const pick = vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-vid', displayName: 'dance.mp4' });
    const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({
      ok: true,
      id: 'mc-0123456789abcdef',
      seconds: 2.0,
      frames: 60,
      engine: 'instant',
      hasHands: true,
      hasFace: true,
      faceFrames: 58,
      quality: { self_collision_frames: 0, finger_lateral_max_deg: 3.4 },
      timingMs: { total_ms: 420 },
    });
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(true);

    render(<MocapTry character="pelica" toast={toast} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
    await click(await screen.findByRole('button', { name: '选择视频' }));
    expect(pick).toHaveBeenCalledWith({ purpose: 'mocap_video' });
    await screen.findByText('dance.mp4');

    const group = screen.getByRole('radiogroup', { name: '动捕推理引擎' });
    await click(within(group).getByRole('radio', { name: '本机极速' }));
    await click(screen.getByRole('button', { name: /开始提取/ }));

    expect(capture).toHaveBeenCalledWith({
      handle: 'h-vid',
      engine: 'instant',
      includeHands: true,
      includeFace: true,
      animeStyle: true,
      maxSeconds: 15,
    });
    const result = await screen.findByRole('group', { name: '提取的动作' });
    expect(result.textContent).toContain('2.0 秒');
    expect(result.textContent).toContain('instant');
    expect(result.textContent).toContain('面部 58 帧');
    expect(result.textContent).toContain('3.4°');

    await click(within(result).getByRole('button', { name: '播放' }));
    await waitFor(() => expect(play).toHaveBeenCalledWith('mc-0123456789abcdef'));
  });

  it('shows failure message when mocap capture fails', async () => {
    mocapService('url');
    vi.spyOn(bridge.files, 'pickFile').mockResolvedValue({ handle: 'h-vid', displayName: 'clip.mp4' });
    vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({ ok: false, reason: 'offline' });

    render(<MocapTry character="pelica" toast={toast} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '本地视频' }));
    await click(await screen.findByRole('button', { name: '选择视频' }));
    await screen.findByText('clip.mp4');
    await click(screen.getByRole('button', { name: /开始提取/ }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('后台服务未连通');
  });

  it('switches to 网页链接, accepts URL input, and invokes mocap.captureVideo with url', async () => {
    mocapService('url');
    const capture = vi.spyOn(bridge.mocap, 'captureVideo').mockResolvedValue({
      ok: true,
      id: 'mc-fedcba9876543210',
      seconds: 3.0,
      frames: 90,
      engine: 'instant',
      hasHands: true,
      hasFace: true,
      faceFrames: 82,
      quality: { finger_lateral_max_deg: 1.2, self_collision_frames: 0, contact_transitions: 2, leg_max_step_deg: 9.5 },
      timingMs: { total_ms: 510 },
    });

    render(<MocapTry character="pelica" toast={toast} />);
    const srcGroup = await screen.findByRole('radiogroup', { name: '视频来源' });
    await click(within(srcGroup).getByRole('radio', { name: '网页链接' }));
    const input = await screen.findByRole('textbox', { name: '网页或视频链接' });
    fireEvent.change(input, { target: { value: 'https://example.com/dance.mp4' } });
    await click(screen.getByRole('button', { name: /开始提取/ }));

    expect(capture).toHaveBeenCalledWith({
      url: 'https://example.com/dance.mp4',
      engine: 'auto',
      includeHands: true,
      includeFace: true,
      animeStyle: true,
      maxSeconds: 15,
    });
    const result = await screen.findByRole('group', { name: '提取的动作' });
    expect(result.textContent).toContain('3.0 秒');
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
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,QUFBQQ==');

    render(<MocapTry character="pelica" toast={toast} />);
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
});
