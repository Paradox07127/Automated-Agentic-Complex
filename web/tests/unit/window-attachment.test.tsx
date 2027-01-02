import { act as flush, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SayResult } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { QuickInput, type QuickInputProps } from '../../src/surfaces/desktop/cmd/input/QuickInput';
import type { Attachment } from '../../src/surfaces/desktop/cmd/input/selection';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const WINDOW: Attachment = { kind: 'window', windowId: 77, pid: 123, app: '预览', bundleId: 'com.apple.Preview', title: 'a.pdf' };

function withBridge() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return bridge;
}
const box = (key: number, props: Partial<QuickInputProps> = {}) =>
  <QuickInput key={key} kind="capsule" role="她" autoFocus={false} look surface="quick_input" onClose={() => {}} onSent={() => {}} {...props} />;
const input = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const type = (value: string) => void fireEvent.change(input(), { target: { value } });
const enter = () => flush(async () => fireEvent.keyDown(input(), { key: 'Enter' }));

describe('a line that returns after its box closed', () => {
  /** `text` sent from a box that has been replaced by one with `next`; `land` answers it. */
  async function reopened(text: string, next: Partial<QuickInputProps> = {}) {
    let land: (r: SayResult) => void = () => {};
    vi.spyOn(withBridge().desktop, 'say').mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const sent = vi.fn();
    const { rerender } = render(box(1, { onSent: sent }));
    type(text);
    await enter();
    rerender(box(2, next));
    return { sent, rerender, land: (r: SayResult) => flush(async () => land(r)) };
  }

  it('keeps what was typed since', async () => {
    const drop = vi.fn();
    const { land, rerender } = await reopened('旧的', { attachment: WINDOW, onDrop: drop });
    expect(input().value).toBe('');
    type('新的');
    await land({ ok: true });
    expect(drop).not.toHaveBeenCalled();
    rerender(box(3));
    expect(input().value).toBe('新的');
    type('');
  });

  it('reaches the log when it went out, and leaves the next box empty', async () => {
    const { land, sent, rerender } = await reopened('发出的');
    await land({ ok: true });
    expect(sent.mock.calls[0]?.[0]).toBe('发出的');
    rerender(box(3));
    expect(input().value).toBe('');
  });

  it('stays out of the log once 结束 ended the talk', async () => {
    let land: (r: SayResult) => void = () => {};
    vi.spyOn(withBridge().desktop, 'say').mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const sent = vi.fn();
    render(box(1, { kind: 'row', onSent: sent, onEnd: () => {} }));
    type('算了');
    await enter();
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '结束' })));
    await flush(async () => land({ ok: true }));
    expect(sent).not.toHaveBeenCalled();
  });

  it('comes back with its reason when it failed', async () => {
    const { land } = await reopened('要发的话');
    await land({ ok: false, reason: 'rejected', detail: '坏了' });
    expect(input().value).toBe('要发的话');
    screen.getByText(/坏了/);
    type('');
  });
});

it('重试发送 does not send a window ✕ took off, nor twice for two clicks', async () => {
  const bridge = withBridge();
  const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
  function Box() {
    const [attachment, setAttachment] = useState<Attachment | null>(WINDOW);
    return box(1, { attachment, onDrop: () => setAttachment(null) });
  }
  render(<Box />);
  type('这是什么');
  await enter();
  expect(say.mock.calls[0]![0]).toMatchObject({ text: '这是什么', look_window: { window_id: 77, pid: 123 } });
  const request = bridge.agentd.request.bind(bridge.agentd);
  const probes: Array<() => void> = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation((...args) => new Promise((resolve) => probes.push(() => resolve(request(...args)))));
  const click = (name: string) => flush(async () => fireEvent.click(screen.getByRole('button', { name })));
  await click('重试发送');
  await click('不附带此窗口');
  await flush(async () => probes.shift()!());
  expect(say).toHaveBeenCalledTimes(1);
  await click('重试发送');
  await click('重试发送');
  for (const answer of probes) await flush(async () => answer());
  expect(say).toHaveBeenCalledTimes(2);
  expect(say.mock.calls[1]![0]).not.toHaveProperty('look_window');
});

it('says the model could not be checked, and 重试 checks again', async () => {
  const bridge = withBridge();
  vi.spyOn(bridge.agentd, 'request').mockResolvedValueOnce({ status: 500, body: {}, error: { code: 'internal_error' } } as never);
  render(box(1));
  expect(await screen.findByText('未能检查模型状态')).toBeTruthy();
  await flush(async () => fireEvent.click(screen.getByRole('button', { name: '重试' })));
  await waitFor(() => expect(screen.queryByText('未能检查模型状态')).toBeNull());
});

it('a line that found no agentd goes by itself once agentd is back, and one that asks for the window in front waits for ⏎', async () => {
  for (const front of [false, true]) {
    const bridge = withBridge();
    const now = await bridge.app.runtime();
    let push: (s: typeof now) => void = () => {};
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(now), (push = cb), () => {}));
    const link = (agentd_connection: 'offline' | 'connected') => flush(async () => push({ ...now, agentd_connection }));
    const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValueOnce({ ok: false, reason: 'agentd' }).mockResolvedValue({ ok: true });
    render(box(1));
    if (front) await flush(async () => fireEvent.click(screen.getByRole('button', { name: '附上当前窗口' })));
    type('你好');
    const field = input();
    await link('offline');
    await enter();
    // The same field, so it keeps the keyboard.
    expect(input()).toBe(field);
    expect(field.value).toBe('你好');
    screen.getByText('后台服务正在恢复');
    await link('connected');
    expect(screen.queryByText('后台服务正在恢复')).toBeNull();
    expect(say).toHaveBeenCalledTimes(front ? 1 : 2);
    expect(input().value).toBe(front ? '你好' : '');
    type('');
    cleanup();
  }
});

it('notifies the desktop when agentd omitted an unavailable default workspace scope', async () => {
  const bridge = withBridge();
  const notice = vi.spyOn(bridge.desktop, 'notice');
  vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: true, line: 'l1', scopeWarning: 'scope_revoked' });
  render(box(1));
  type('看看目录');
  await enter();
  expect(notice).toHaveBeenCalledExactlyOnceWith('工作目录已不可用，本次发送未附带该目录');
});
