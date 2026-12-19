import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StackPayload } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { useBubbleCards } from '../../src/surfaces/desktop/bubble/useBubbleCards';
import { VoiceHintStackCard } from '../../src/surfaces/stack/cards/VoiceHintStackCard';
import { stubMatchMedia } from './mediaStub';

// The voice card's model download shows on the shared LoadBar, light lines for the dark frame.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

describe('voice hint download', () => {
  it('draws the download on a dark-tone LoadBar at its share', () => {
    const card = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: 0, phase: 'downloading', title: '首次使用需下载语音识别模型', fraction: 0.42, received_mb: 42, total_mb: 100 } as const;
    render(<VoiceHintStackCard card={card} act={() => {}} />);
    const bar = screen.getByRole('meter', { name: '下载进度' });
    expect(bar.getAttribute('data-stub')).toBe('LoadBar');
    expect(bar.getAttribute('data-tone')).toBe('dark');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
  });
});

describe('voice base download cancel', () => {
  const downloading = (id: 'voice-base' | 'voice-hint') => ({ id, kind: 'notice', variant: 'voice', at: 0, phase: 'downloading', title: '正在下载语音合成底模', fraction: 0.3 }) as const;

  it('offers 取消 on the base model download, which posts /voice/base/cancel', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const request = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { state: 'absent' } });
    window.agenticComplex = bridge;
    render(<VoiceHintStackCard card={downloading('voice-base')} act={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('POST', '/voice/base/cancel', undefined));
  });

  it('says why when the cancel fails', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    vi.spyOn(bridge.agentd, 'request').mockRejectedValue(new Error('后台服务没有响应'));
    window.agenticComplex = bridge;
    render(<VoiceHintStackCard card={downloading('voice-base')} act={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(await screen.findByText('取消下载失败：后台服务没有响应')).toBeTruthy();
  });

  it('offers no 取消 on the recognition model download, which the shell runs', () => {
    render(<VoiceHintStackCard card={downloading('voice-hint')} act={() => {}} />);
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
  });
});

describe('voice base ask', () => {
  const gsv = { id: 'voice-base', kind: 'notice', variant: 'voice', at: 0, phase: 'download_ask', title: '要下载语音合成模型', text: '约 2.6 GB，来自 GitHub。下载前角色只用文字回复。' } as const;
  const breeze = { ...gsv, engine: 'breeze', title: '要下载 Breeze 语音模型', text: '在「功能 › 语音」里下载或导入模型。下载前角色只用文字回复。' } as const;

  it('downloads the GPT-SoVITS base model in place, as before', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const request = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { state: 'downloading' } });
    window.agenticComplex = bridge;
    render(<VoiceHintStackCard card={gsv} act={() => {}} />);
    expect(screen.getByRole('button', { name: '从文件夹导入' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('POST', '/voice/base/retry', undefined));
  });

  it('under Breeze opens the voice card on 功能, and 以后再说 puts it away', () => {
    const act = vi.fn();
    render(<VoiceHintStackCard card={breeze} act={act} />);
    expect(screen.getByText('在「功能 › 语音」里下载或导入模型。下载前角色只用文字回复。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '从文件夹导入' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '去下载' }));
    expect(act).toHaveBeenCalledWith({ type: 'open', to: { page: 'features', item: 'tts' }, message: '已在主窗口打开：功能 › 语音' });
    fireEvent.click(screen.getByRole('button', { name: '以后再说' }));
    expect(act).toHaveBeenLastCalledWith({ type: 'archive', id: 'voice-base' });
  });

  it('under Breeze shows only while GET /voice/models has no current model', async () => {
    for (const [current, shown] of [[null, true], ['breeze-q8', false]] as const) {
      const bridge = createFakeBridge({ surface: 'stack', still: true });
      const request = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { models: [], job: null, current } });
      window.agenticComplex = bridge;
      const payload: StackPayload = { now: 0, cards: [breeze], history: [] };
      const { result, unmount } = renderHook(() => useBubbleCards(payload, false));
      await waitFor(() => expect(request).toHaveBeenCalledWith('GET', '/voice/models', undefined));
      await waitFor(() => expect(result.current.voice?.id ?? null).toBe(shown ? 'voice-base' : null));
      unmount();
    }
  });

  it('shows the GPT-SoVITS ask without reading /voice/models', () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const request = vi.spyOn(bridge.agentd, 'request');
    window.agenticComplex = bridge;
    const payload: StackPayload = { now: 0, cards: [gsv], history: [] };
    const { result } = renderHook(() => useBubbleCards(payload, false));
    expect(result.current.voice?.id).toBe('voice-base');
    expect(request).not.toHaveBeenCalled();
  });
});
