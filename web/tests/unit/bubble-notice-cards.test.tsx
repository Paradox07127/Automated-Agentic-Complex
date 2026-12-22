import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StackPayload } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// The voice hints and the avatar loading card native pushes on its stack, drawn in the notice strip beside her head; the
// 屏幕识读 receipt draws nothing (bubble-notice-strip.test.tsx).

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const NOW = 1_800_000_000_000;
type Card = StackPayload['cards'][number];

function mountBubble() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  render(<BubbleRoot />);
  return {
    bridge,
    cards: (list: Card[]) => flush(async () => cards?.({ now: NOW, cards: list, history: [] })),
  };
}

const voice = (extra: Partial<Extract<Card, { variant: 'voice' }>> = {}): Card => ({
  id: 'voice-hint',
  kind: 'notice',
  variant: 'voice',
  at: NOW,
  phase: 'listening',
  title: '正在录音',
  ...extra,
});
const DENIED = voice({ phase: 'mic_denied', title: '麦克风被拒', text: 'Agentic Complex 没有麦克风权限，按住说话用不了' });
const FAILED: Card = { id: 'avatar-loading', kind: 'notice', variant: 'loading', at: NOW, phase: 'failed', title: '角色进程没能启动' };

describe('the notice strip draws native voice and loading cards', () => {
  it('shows a denied microphone with the way to settings, and both buttons act', async () => {
    const b = mountBubble();
    const open = vi.spyOn(b.bridge.window, 'openMain').mockImplementation(() => {});
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([DENIED]);
    const card = screen.getByRole('status', { name: '语音：麦克风被拒' });
    within(card).getByText('Agentic Complex 没有麦克风权限，按住说话用不了');
    fireEvent.click(within(card).getByRole('button', { name: '前往系统权限' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0]).toContain('settings');
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(collapse).toHaveBeenCalledWith('voice-hint');
  });

  it('shows a failed avatar with 重新启动', async () => {
    const b = mountBubble();
    const restart = vi.spyOn(b.bridge.supervisor, 'restart');
    await b.cards([FAILED]);
    const card = screen.getByRole('status', { name: '角色：角色进程没能启动' });
    within(card).getByText('角色加载失败');
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '重新启动' })));
    expect(restart).toHaveBeenCalledWith('avatar');
  });

  it("shows the voice base model's failure; 重试 asks agentd to download it again and 关闭 puts it away", async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { state: 'downloading' } });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([voice({ id: 'voice-base', phase: 'download_failed', title: '语音合成模型下载失败', text: '网络下载失败' })]);
    const card = screen.getByRole('status', { name: '语音：语音合成模型下载失败' });
    within(card).getByText('网络下载失败');
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '重试' })));
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([['POST', '/voice/base/retry']]);
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(collapse).toHaveBeenCalledWith('voice-base');
  });

  it('asks before the voice base model downloads: 下载 asks agentd to download it, 以后再说 puts the card away', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { state: 'downloading' } });
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([voice({ id: 'voice-base', phase: 'download_ask', title: '要下载语音合成模型', text: '约 2.6 GB，来自 GitHub、Hugging Face。下载前角色只用文字回复。' })]);
    const card = screen.getByRole('status', { name: '语音：要下载语音合成模型' });
    within(card).getByText('约 2.6 GB，来自 GitHub、Hugging Face。下载前角色只用文字回复。');
    expect(within(card).queryByRole('meter')).toBeNull();
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '下载' })));
    expect(request.mock.calls.map((c) => [c[0], c[1]])).toEqual([['POST', '/voice/base/retry']]);
    fireEvent.click(within(card).getByRole('button', { name: '稍后再说' }));
    expect(collapse).toHaveBeenCalledWith('voice-base');
  });

  it('从文件夹导入 on the base model cards picks a folder and asks agentd to import it; a cancelled pick sends nothing', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { state: 'downloading' } });
    const pick = vi.spyOn(b.bridge.files, 'pickFolder').mockResolvedValueOnce(null).mockResolvedValue({ handle: 'H1', displayName: 'gsv' });
    await b.cards([voice({ id: 'voice-base', phase: 'download_ask', title: '要下载语音合成模型', text: '约 2.6 GB' })]);
    const card = screen.getByRole('status', { name: '语音：要下载语音合成模型' });
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '从文件夹导入' })));
    expect(request).not.toHaveBeenCalled();
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '从文件夹导入' })));
    expect(pick).toHaveBeenCalledWith({ purpose: 'voice_base' });
    expect(request.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([['POST', '/voice/base/import', { folder: { handle: 'H1', displayName: 'gsv' } }]]);
  });

  it('asks before the recognition model downloads: 下载 asks the shell, not agentd; 以后再说 puts the card away', async () => {
    const b = mountBubble();
    const request = vi.spyOn(b.bridge.agentd, 'request');
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([voice({ phase: 'download_ask', title: '要下载语音识别模型', text: '约 240 MB，来自 Hugging Face。下载后才能按住说话。' })]);
    const card = screen.getByRole('status', { name: '语音：要下载语音识别模型' });
    within(card).getByText('约 240 MB，来自 Hugging Face。下载后才能按住说话。');
    expect(within(card).queryByRole('meter')).toBeNull();
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '下载' })));
    expect(decide).toHaveBeenCalledWith('voice-hint', { kind: 'download' });
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button', { name: '稍后再说' }));
    expect(collapse).toHaveBeenCalledWith('voice-hint');
  });

  it('a recognition model download the shell did not take says so on the card', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.stack, 'decide').mockRejectedValue(new Error('card changed'));
    await b.cards([voice({ phase: 'download_failed', title: '语音识别模型下载失败', text: '网络下载失败' })]);
    const card = screen.getByRole('status', { name: '语音：语音识别模型下载失败' });
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '重试' })));
    expect(within(card.closest<HTMLElement>('[data-strip]')!).getByRole('alert').textContent).toMatch(/^未能送达：/);
  });
});
