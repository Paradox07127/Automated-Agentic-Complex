import { act as flush, cleanup, fireEvent, render, renderHook, screen, act, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand } from '../../src/bridge/protocol';
import { QuickInput } from '../../src/surfaces/desktop/cmd/input/QuickInput';
import { dropSay, stageDrop, useAttachment } from '../../src/surfaces/desktop/cmd/input/selection';

// The window she was dragged onto, which native sends just before 快速输入 opens, goes with the line as `lookWindow`.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  stageDrop(null);
  delete window.agenticComplex;
});

const WINDOW: Extract<DesktopCommand, { kind: 'window' }> = { kind: 'window', windowId: 77, pid: 123, app: '预览', bundleId: 'com.apple.Preview', title: 'a.pdf' };

function withCommands() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const listeners = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  });
  const send = async (...cs: DesktopCommand[]) => {
    for (const c of cs) await flush(async () => listeners.forEach((cb) => cb(c)));
  };
  return { bridge, send };
}

describe('window attachment', () => {
  it('dropSay looks at the window instead of attaching the current one', () => {
    const r = dropSay({ text: '这是什么', attachWindow: true }, WINDOW);
    expect(r.lookWindow).toEqual({ windowId: 77, pid: 123 });
    expect(r.attachWindow).toBe(false);
    expect(r.text).toBe('这是什么');
  });

  it('a window command before an input open is the attachment and clears a staged drop', async () => {
    const { send } = withCommands();
    const { result } = renderHook(() => useAttachment());
    stageDrop([{ kind: 'url', url: 'https://example.com' }]);
    await send(WINDOW, { kind: 'open', mode: 'input' });
    expect(result.current).toEqual(WINDOW);
    await send({ kind: 'open', mode: 'input' });
    expect(result.current).toBeNull();
    await send(WINDOW, { kind: 'open', mode: 'ring' });
    expect(result.current).toBeNull();
  });

  it('快速输入 with a window and nothing typed sends 看看这个窗口 with lookWindow, and 附上当前窗口 is not offered', async () => {
    const { bridge } = withCommands();
    const say = vi.spyOn(bridge.desktop, 'say');
    render(<QuickInput kind="capsule" role="她" autoFocus={false} look attachment={WINDOW} surface="quick_input" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: '附上当前窗口' })).toBeNull();
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith({ text: '请查看当前窗口', attachWindow: false, lookWindow: { windowId: 77, pid: 123 }, surface: 'quick_input' });
  });

  it('a line that returns after the box reopened keeps what was typed since and the attachment', async () => {
    const { bridge } = withCommands();
    let land: (r: { ok: true }) => void = () => {};
    vi.spyOn(bridge.desktop, 'say').mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const drop = vi.fn();
    const box = (key: number) => <QuickInput key={key} kind="capsule" role="她" autoFocus={false} look attachment={WINDOW} surface="quick_input" onDrop={drop} onClose={() => {}} />;
    const { rerender, unmount } = render(box(1));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '旧的' } });
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    rerender(box(2));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新的' } });
    await flush(async () => land({ ok: true }));
    expect(screen.getByRole('textbox')).toHaveProperty('value', '新的');
    expect(drop).not.toHaveBeenCalled();
    unmount();
    render(box(3));
    expect(screen.getByRole('textbox')).toHaveProperty('value', '新的');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
  });

  it('a box reopened while its line goes out starts empty, and the line still reaches the log', async () => {
    const { bridge } = withCommands();
    let land: (r: { ok: true }) => void = () => {};
    vi.spyOn(bridge.desktop, 'say').mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const sent = vi.fn();
    const box = (key: number) => <QuickInput key={key} kind="capsule" role="她" autoFocus={false} look surface="quick_input" onClose={() => {}} onSent={sent} />;
    const { rerender } = render(box(1));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '发出的' } });
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    rerender(box(2));
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
    await flush(async () => land({ ok: true }));
    expect(sent).toHaveBeenCalledWith('发出的');
  });

  it('a line that returns after the box closed leaves the next opening empty', async () => {
    const { bridge } = withCommands();
    let land: (r: { ok: true }) => void = () => {};
    vi.spyOn(bridge.desktop, 'say').mockImplementation(() => new Promise((resolve) => (land = resolve)));
    const box = <QuickInput kind="capsule" role="她" autoFocus={false} look attachment={WINDOW} surface="quick_input" onClose={() => {}} />;
    const { unmount } = render(box);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '发出的' } });
    await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    unmount();
    await flush(async () => land({ ok: true }));
    render(box);
    expect(screen.getByRole('textbox')).toHaveProperty('value', '');
  });

  describe('重新检测 after a kernel failure sends what the box holds now', () => {
    function Box() {
      const [attachment, setAttachment] = useState<typeof WINDOW | null>(WINDOW);
      return <QuickInput kind="capsule" role="她" autoFocus={false} look attachment={attachment} surface="quick_input" onDrop={() => setAttachment(null)} onClose={() => {}} />;
    }
    async function failOnce() {
      const { bridge } = withCommands();
      const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
      render(<Box />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '这是什么' } });
      await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
      expect(say.mock.calls[0]![0]).toMatchObject({ text: '这是什么', lookWindow: { windowId: 77, pid: 123 } });
      return say;
    }
    const recheck = () => flush(async () => fireEvent.click(screen.getByRole('button', { name: '重试发送' })));

    it('not at all when ✕ took the window off while its runtime probe ran, and once for two clicks', async () => {
      const say = await failOnce();
      const bridge = window.agenticComplex!;
      const request = bridge.agentd.request.bind(bridge.agentd);
      const probes: Array<() => void> = [];
      vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
        path.startsWith('/character/runtime?refresh=1')
          ? new Promise((resolve) => probes.push(() => resolve(request(method, path, body))))
          : request(method, path, body));
      await recheck();
      fireEvent.click(screen.getByRole('button', { name: '不附带此窗口' }));
      await flush(async () => probes.shift()!());
      expect(say).toHaveBeenCalledTimes(1);
      await recheck();
      await recheck();
      for (const go of probes) await flush(async () => go());
      expect(say).toHaveBeenCalledTimes(2);
      expect(say.mock.calls[1]![0]).not.toHaveProperty('lookWindow');
    });

    it('not at all when the box is empty and ✕ took off the window its blank line asked about', async () => {
      const { bridge } = withCommands();
      const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
      const req = vi.spyOn(bridge.agentd, 'request');
      render(<Box />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
      await flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
      expect(say.mock.calls[0]![0]).toMatchObject({ text: '请查看当前窗口' });
      fireEvent.click(screen.getByRole('button', { name: '不附带此窗口' }));
      await recheck();
      await waitFor(() => expect(req.mock.calls.some(([, p]) => p.includes('/character/runtime?refresh=1'))).toBe(true));
      await flush(async () => {});
      expect(say).toHaveBeenCalledTimes(1);
    });
  });
});

describe('QuickInput model check', () => {
  it('says the model could not be checked when GET /character/runtime fails, and 重试 checks again', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementationOnce(async () => ({ status: 500, body: { error: 'internal_error' }, error: { code: 'internal_error' } }) as never)
      .mockImplementation((method, path, body) => request(method, path, body));
    window.agenticComplex = bridge;
    render(<QuickInput kind="capsule" role="她" autoFocus={false} look surface="quick_input" onClose={() => {}} />);
    expect(await screen.findByText('未能检查模型状态')).toBeTruthy();
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '重试' })));
    await waitFor(() => expect(screen.queryByText('未能检查模型状态')).toBeNull());
  });
});

describe('QuickInput 重启后台服务', () => {
  it('asks once while the restart runs, says so, and clears the error once agentd answers', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = bridge;
    let done: () => void = () => {};
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockImplementation(() => new Promise<void>((resolve) => (done = resolve)) as never);
    render(<QuickInput kind="capsule" role="她" autoFocus={false} look initial={{ text: '你好', error: { ok: false, reason: 'agentd' } }} surface="quick_input" onClose={() => {}} />);
    const button = () => screen.getByRole('button', { name: '重启后台服务' });
    await flush(async () => fireEvent.click(button()));
    expect(screen.getByText('正在重启后台服务…')).toBeTruthy();
    await flush(async () => fireEvent.click(button()));
    expect(restart).toHaveBeenCalledTimes(1);
    await flush(async () => done());
    expect(screen.queryByText('后台服务未运行')).toBeNull();
  });
});

describe('QuickInput recheck', () => {
  it('QuickInput onRecheck probes /character/runtime?refresh=1 before re-sending', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: false, reason: 'kernel' });
    window.agenticComplex = bridge;

    render(<QuickInput kind="capsule" role="她" autoFocus={false} look surface="quick_input" onClose={() => {}} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '试一下' } });
    await act(async () => void fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }));
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '重试发送' })));
    await waitFor(() => expect(req.mock.calls.some(([, p]) => p.includes('/character/runtime?refresh=1'))).toBe(true));
  });
});
