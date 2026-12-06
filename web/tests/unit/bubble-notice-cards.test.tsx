import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StackPayload } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { bubbleCards } from '../../src/surfaces/desktop/bubble/demo';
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
const ROW = Object.fromEntries(errors.errors.map((e) => [e.code, e]));
const REMINDER: Card = { id: 'rem-c1', kind: 'notice', variant: 'reminder', at: NOW - 60_000, title: 'c1 组会', commitment_id: 'c1' };

const bubbleCard = () => document.querySelector<HTMLElement>('[data-bubble]');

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

  it("shows the day's 80% usage notice as a 费用 strip whose one button opens the cap's row", async () => {
    const b = mountBubble();
    const open = vi.spyOn(b.bridge.window, 'openMain').mockImplementation(() => {});
    await b.cards([{ id: 'usage-1', kind: 'notice', variant: 'usage', at: NOW, title: '今日费用 $4.12 / $5.00，已到上限的 82%' }]);
    const strip = document.querySelector('[data-strip][data-tone="warn"]') as HTMLElement;
    within(strip).getByText('今日费用 $4.12 / $5.00，已到上限的 82%');
    within(strip).getByText('费用');
    fireEvent.click(within(strip).getByRole('button', { name: '调整上限' }));
    expect(open.mock.calls[0]![0]).toMatch(/settings\?group=kernel&item=capUsd/);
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

  it('shows a failed start with the table reason and next step, the code and detail folded', async () => {
    const b = mountBubble();
    await b.cards([{ ...FAILED, title: ROW.pack_clip_missing!.user_reason, code: 'pack_clip_missing', detail: 'Step(si): missing clip idle_01' }]);
    const card = screen.getByRole('status', { name: `角色：${ROW.pack_clip_missing!.user_reason}` });
    within(card).getByText(ROW.pack_clip_missing!.user_reason);
    within(card).getByText(ROW.pack_clip_missing!.user_next);
    expect(card.textContent).toContain('代码 pack_clip_missing');
    expect(card.textContent).not.toContain('missing clip');
    fireEvent.click(within(card).getByRole('button', { name: /详情/ }));
    expect(card.querySelector('[data-part="raw"]')?.textContent).toBe('Step(si): missing clip idle_01');
    within(card).getByRole('button', { name: '重新启动' });
  });

  it('a due reminder takes the place before the voice card', async () => {
    const b = mountBubble();
    await b.cards([DENIED, REMINDER]);
    screen.getByText('c1 组会');
    expect(screen.queryByRole('status', { name: '语音：麦克风被拒' })).toBeNull();
  });

  it('the loading card takes the place before the voice card', async () => {
    const b = mountBubble();
    await b.cards([DENIED, FAILED]);
    screen.getByRole('status', { name: '角色：角色进程没能启动' });
    expect(screen.queryByRole('status', { name: '语音：麦克风被拒' })).toBeNull();
  });

  it("shows the voice base model's download with its own line and no MB readout", async () => {
    const b = mountBubble();
    await b.cards([voice({ id: 'voice-base', phase: 'downloading', title: '首次使用需下载语音合成模型', text: '下载完成前以文字回复', fraction: 0.4 })]);
    const card = screen.getByRole('status', { name: '语音：首次使用需下载语音合成模型' });
    within(card).getByText('下载完成前以文字回复 │ 40%');
    within(card).getByRole('meter', { name: '下载进度' });
    expect(card.textContent).not.toContain('MB');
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
    fireEvent.click(within(card).getByRole('button', { name: '以后再说' }));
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

  it('offers 从文件夹导入 after the base model failed, says when the import failed, and never on the recognition model card', async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 404, body: { error: 'no_base' } });
    vi.spyOn(b.bridge.files, 'pickFolder').mockResolvedValue({ handle: 'H1', displayName: 'gsv' });
    await b.cards([voice({ id: 'voice-base', phase: 'download_failed', title: '语音合成模型下载失败', text: '文件夹里缺 3 个底模文件' })]);
    const base = screen.getByRole('status', { name: '语音：语音合成模型下载失败' });
    await flush(async () => fireEvent.click(within(base).getByRole('button', { name: '从文件夹导入' })));
    expect(base.textContent).toContain('导入失败：');
    await b.cards([voice({ id: 'voice-hint', phase: 'download_failed', title: '语音识别模型下载失败', text: '网络下载失败' })]);
    const hint = screen.getByRole('status', { name: '语音：语音识别模型下载失败' });
    expect(within(hint).queryByRole('button', { name: '从文件夹导入' })).toBeNull();
  });

  it("says why 下载 failed on the ask", async () => {
    const b = mountBubble();
    vi.spyOn(b.bridge.agentd, 'request').mockResolvedValue({ status: 503, body: { error: 'no_tts' } });
    await b.cards([voice({ id: 'voice-base', phase: 'download_ask', title: '要下载语音合成模型', text: '约 2.6 GB，来自 GitHub、Hugging Face。下载前角色只用文字回复。' })]);
    const card = screen.getByRole('status', { name: '语音：要下载语音合成模型' });
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '下载' })));
    expect(card.textContent).toContain('下载失败：');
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
    fireEvent.click(within(card).getByRole('button', { name: '以后再说' }));
    expect(collapse).toHaveBeenCalledWith('voice-hint');
  });

  it("shows the recognition model's failed download; 重试 asks the shell again and 关闭 puts it away", async () => {
    const b = mountBubble();
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    const collapse = vi.spyOn(b.bridge.stack, 'collapse').mockResolvedValue(undefined);
    await b.cards([voice({ phase: 'download_failed', title: '语音识别模型下载失败', text: '下载没有完成' })]);
    const card = screen.getByRole('status', { name: '语音：语音识别模型下载失败' });
    within(card).getByText('下载没有完成');
    await flush(async () => fireEvent.click(within(card).getByRole('button', { name: '重试' })));
    expect(decide).toHaveBeenCalledWith('voice-hint', { kind: 'download' });
    fireEvent.click(within(card).getByRole('button', { name: '关闭' }));
    expect(collapse).toHaveBeenCalledWith('voice-hint');
  });

  it('shows no MB readout while the size of the recognition model download is not known yet', async () => {
    const b = mountBubble();
    await b.cards([voice({ phase: 'downloading', title: '首次使用需下载语音识别模型', fraction: 0, received_mb: 0, total_mb: 0 })]);
    const card = screen.getByRole('status', { name: '语音：首次使用需下载语音识别模型' });
    expect(card.textContent).not.toContain('MB');
  });

  it('says the recognition model is downloaded', async () => {
    const b = mountBubble();
    await b.cards([voice({ phase: 'downloaded', title: '已下载', text: '识别模型已下载，按住说话即可' })]);
    const card = screen.getByRole('status', { name: '语音：已下载' });
    within(card).getByText('识别模型已下载，按住说话即可');
    expect(within(card).queryByRole('button', { name: /下载|重试/ })).toBeNull();
  });

  it('does not draw a collapsed voice card', async () => {
    const b = mountBubble();
    await b.cards([voice({ collapsed: true })]);
    expect(screen.queryByRole('status', { name: '语音：正在录音' })).toBeNull();
    expect(bubbleCard()).toBeNull();
  });
});

const LOOK_TITLE = '已识读：Xcode — AppDelegate.swift';
const look = (extra: { collapsed?: boolean } = {}): Card => ({
  id: 'look-1',
  kind: 'notice',
  variant: 'look',
  at: NOW,
  title: LOOK_TITLE,
  ...extra,
});

describe('the bubble leaves the 屏幕识读 receipt to the status column', () => {
  it('a due reminder shows beside an open receipt', async () => {
    const b = mountBubble();
    await b.cards([look(), REMINDER]);
    screen.getByText('c1 组会');
    expect(screen.queryByText(LOOK_TITLE)).toBeNull();
  });

  it('does not draw a collapsed receipt', async () => {
    const b = mountBubble();
    await b.cards([look({ collapsed: true })]);
    expect(screen.queryByText(LOOK_TITLE)).toBeNull();
    expect(bubbleCard()).toBeNull();
  });
});

describe('bubbleCards gives the browser preview one card per demo', () => {
  it.each([
    ['voice', 'voice'],
    ['mic', 'voice'],
    ['voice-base', 'voice'],
    ['voice-base-failed', 'voice'],
    ['loading', 'loading'],
    ['look', 'look'],
  ] as const)('demo=%s gives one %s card', (demo, variant) => {
    const cards = bubbleCards(demo)?.cards ?? [];
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'notice', variant });
  });

  it('demo=mic is the denied microphone and demo=look the read window', () => {
    expect(bubbleCards('mic')?.cards[0]).toMatchObject({ phase: 'mic_denied', title: '麦克风被拒' });
    expect(bubbleCards('look')?.cards[0]).toMatchObject({ title: LOOK_TITLE });
  });

  it('no demo gives no cards', () => {
    expect(bubbleCards(null)?.cards).toEqual([]);
  });
});
