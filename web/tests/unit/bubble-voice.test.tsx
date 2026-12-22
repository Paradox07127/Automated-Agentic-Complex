import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState, RuntimeSnapshot, StreamEvent } from '../../src/bridge';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { lingerMs } from '../../src/surfaces/desktop/comm/commReducer';
import { stubMatchMedia } from './mediaStub';

// Her voiced line or thought in the bubble: 语音准备中 until her voice starts, and its time runs only after her voice ended.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const TEXT = '构建失败在第 42 行，补上分号再跑一次。';

/** BubbleRoot on the fake bridge with `/feed` lines, desktop.onState's `playback` and app.runtime's voice state pushed by the test. */
async function mountBubble(tts: RuntimeSnapshot['tts']['state'] = 'cold') {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  const feed = new Set<(e: StreamEvent) => void>();
  let state: ((s: DesktopState) => void) | null = null;
  let presence: ((raw: unknown) => void) | null = null;
  let shown: DesktopState | null = null;
  const base = await new Promise<DesktopState>((resolve) => bridge.desktop.onState(resolve));
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => {
    presence = cb;
    return () => {};
  });
  vi.spyOn(bridge.stack, 'onCards').mockImplementation(() => () => {});
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    feed.add(cb);
    return () => feed.delete(cb);
  });
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    state = cb;
    return () => {};
  });
  const snapshot = await bridge.app.runtime();
  const voiced = { ...snapshot, tts: { ...snapshot.tts, state: tts } };
  vi.spyOn(bridge.app, 'runtime').mockResolvedValue(voiced);
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(voiced), () => {}));
  render(<BubbleRoot />);
  await flush(async () => {});
  const push = (playback: DesktopState['playback']) =>
    flush(async () => {
      shown = { ...(shown ?? base), playback };
      state?.(shown);
    });
  await push({});
  return {
    playback: push,
    presence: (raw: unknown) => flush(async () => presence?.(raw)),
    line: (id: string, text: string, extra: Record<string, unknown> = {}) =>
      flush(async () => {
        const data = JSON.stringify({ line_id: id, text_delta: text, final: false, cancelled: false, error: null, lane: 'character', reason: null, ...extra });
        feed.forEach((cb) => cb({ event: 'line', id, data }));
      }),
  };
}

const said = (text: string) => screen.queryByText(text, { ignore: '[inert] *, script, style' });
const wait = (ms: number) => flush(async () => vi.advanceTimersByTime(ms));

describe('her voiced line', () => {
  it('stays its words\' whole time from a second after her voice ended', async () => {
    vi.useFakeTimers();
    const b = await mountBubble();
    await b.line('l1', TEXT, { speak: true, utterance_id: 'u1' });
    await b.playback({ u1: 'playing' });
    await b.line('l1', '', { speak: true, utterance_id: 'u1', final: true });
    await wait(lingerMs(TEXT) + 5000);
    expect(said(TEXT)).not.toBeNull();
    await b.playback({ u1: 'ended' });
    await wait(1000);
    await wait(lingerMs(TEXT) - 200);
    expect(said(TEXT)).not.toBeNull();
    await wait(400);
    expect(said(TEXT)).toBeNull();
  });

  it('runs its words\' time 60 s after its voice started without an ended', async () => {
    vi.useFakeTimers();
    const b = await mountBubble();
    await b.line('l1', TEXT, { speak: true, utterance_id: 'u1' });
    await b.line('l1', '', { speak: true, utterance_id: 'u1', final: true });
    await b.playback({ u1: 'playing' });
    await wait(60_000);
    await wait(lingerMs(TEXT) - 200);
    expect(said(TEXT)).not.toBeNull();
    await wait(400);
    expect(said(TEXT)).toBeNull();
  });

  it('keeps a thought while her voice says it, then its words\' whole time', async () => {
    vi.useFakeTimers();
    const b = await mountBubble();
    await b.presence({ sampled_at: 1_800_000_000, proactive_speech: true, thought: { id: 't1', text: TEXT, offer: null, reply: null, reason: 'error', at: 1_800_000_000, session_id: null } });
    expect(said(TEXT)).not.toBeNull();
    await b.playback({ 'announce-u': 'playing' });
    await wait(lingerMs(TEXT) + 5000);
    expect(said(TEXT)).not.toBeNull();
    await b.playback({ 'announce-u': 'ended' });
    await wait(lingerMs(TEXT) - 200);
    expect(said(TEXT)).not.toBeNull();
    await wait(400);
    expect(said(TEXT)).toBeNull();
  });

  it('gives a thought its words\' whole time after a voice that started seconds after it showed', async () => {
    vi.useFakeTimers();
    const b = await mountBubble();
    await b.presence({ sampled_at: 1_800_000_000, proactive_speech: true, thought: { id: 't2', text: TEXT, offer: null, reply: null, reason: 'error', at: 1_800_000_000, session_id: null } });
    expect(said(TEXT)).not.toBeNull();
    await wait(3000);
    await b.playback({ 'announce-u': 'playing' });
    await wait(lingerMs(TEXT) + 5000);
    await b.playback({ 'announce-u': 'ended' });
    await wait(lingerMs(TEXT) - 200);
    expect(said(TEXT)).not.toBeNull();
    await wait(400);
    expect(said(TEXT)).toBeNull();
  });

  it('keeps 停止 until her voice ended, and while she speaks 停止 stops her voice', async () => {
    const b = await mountBubble();
    const bridge = window.agenticComplex!;
    const stopSpeech = vi.spyOn(bridge.avatar, 'stopSpeech');
    const request = vi.spyOn(bridge.agentd, 'request');
    const stop = () => screen.queryByRole('button', { name: '停止' });
    await b.line('l1', TEXT, { speak: true, utterance_id: 'u1' });
    await b.playback({ u1: 'playing' });
    await b.line('l1', '', { speak: true, utterance_id: 'u1', final: true });
    expect(stop()).not.toBeNull();
    await flush(async () => fireEvent.click(stop()!));
    expect(stopSpeech).toHaveBeenCalledTimes(1);
    await expect(stopSpeech.mock.results[0]!.value).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalledWith('POST', '/turn/cancel', expect.anything());
    await b.playback({ u1: 'stopped' });
    expect(stop()).toBeNull();
  });

  it('streaming while she speaks, 停止 ends the turn and her voice', async () => {
    const b = await mountBubble();
    const bridge = window.agenticComplex!;
    const stopSpeech = vi.spyOn(bridge.avatar, 'stopSpeech');
    const request = vi.spyOn(bridge.agentd, 'request');
    await b.line('l1', '你好，', { speak: true, utterance_id: 'u1' });
    await b.playback({ u1: 'playing' });
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '停止' })));
    expect(request).toHaveBeenCalledWith('POST', '/turn/cancel', { reason: 'client_cancel', line_id: 'l1' });
    expect(stopSpeech).toHaveBeenCalledTimes(1);
  });
});
