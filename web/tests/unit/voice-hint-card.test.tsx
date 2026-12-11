import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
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
